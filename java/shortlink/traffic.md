---
title: 短链平台技术栈-账号和流量包
date: 2026-12-09 21:43:10
---

## 表结构

```sql
create table `account` (
    `id` bigint unsigned not null auto_increment,
    `account_no` bigint default null,
    `head_img` varchar(255) character set utf8mb4 collate utf8mb4_bin default null comment '头像',
    `phone` varchar(128) character set utf8mb4 collate utf8mb4_bin default null comment '手机号',
    `pwd` varchar(128) character set utf8mb4 collate utf8mb4_bin default null comment '密码',
    `secret` varchar(64) character set utf8mb4 collate utf8mb4_bin default null comment '盐,用于个人敏感信息处理',
    `mail` varchar(128) character set utf8mb4 collate utf8mb4_bin default null comment '邮箱',
    `username` varchar(255) character set utf8mb4 collate utf8mb4_bin default null comment '用户名',
    `auth` varchar(32) character set utf8mb4 collate utf8mb4_bin default null comment '认证级别, DEFAULT,REALNAME,ENTERPRISE,访问次数不一样',
    `gmt_create` datetime default CURRENT_TIMESTAMP,
    `gmt_modified` datetime default CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_phone` (`phone`) USING BTREE,
    UNIQUE KEY `uk_account` (`account_no`) USING BTREE
)ENGINE=InnoDB AUTO_INCREMENT=1 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

create table `traffic` (
    `id` bigint unsigned not null auto_increment,
    `day_limit` int default null comment '每天限制多少条短链',
    `day_used` int default null comment '当天用了多少条短链',
    `total_limit` int default null comment '总次数,活码才用',
    `account_no` bigint default null comment '账号',
    `out_trade_no` varchar(64) character set utf8mb4 collate utf8mb4_bin default null comment '订单号',
    `level` varchar(64) character set utf8mb4 collate utf8mb4_bin default null comment '产品层级:FIRST 青铜,SECOND 黄金,THIRD 钻石',
    `expired_date` date default null comment '过期日期',
    `plugin_type` varchar(64) character set utf8mb4 collate utf8mb4_bin default null comment '插件类型',
    `product_id` bigint default null comment '商品主键',
    `gmt_create` datetime default CURRENT_TIMESTAMP,
    `gmt_modified` datetime default CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_trade_no` (`out_trade_no`, `account_no`) USING BTREE,
    KEY `idx_account_no` (`account_no`) USING BTREE
)ENGINE=InnoDB AUTO_INCREMENT=1 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

create table `traffic_task` (
    `id` bigint unsigned not null auto_increment,
    `account_no` bigint default null comment '账号',
    `traffic_id` bigint default null comment '流量包 id',
    `use_times` int default null comment '使用次数',
    `lock_state` varchar(16) character set utf8mb4 collate utf8mb4_bin default null comment '锁定状态 LOCK,完成 FINISH,取消 CANCEL',
    `message_id` varchar(64) character set utf8mb4 collate utf8mb4_bin default null comment '唯一标识',
    `gmt_create` datetime default CURRENT_TIMESTAMP,
    `gmt_modified` datetime default CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_msg_id` (`message_id`) USING BTREE,
    KEY `idx_release` (`account_no`, `id`) USING BTREE
)ENGINE=InnoDB AUTO_INCREMENT=1 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin comment '流量包任务表';
```

## 思考点

- 账号和流量包的关系是: 一对多
- `traffic`流量包表
    - 思考点
        - 海量数据下每天免费次数怎么更新?
        - 海量数据付费流量套餐包每天次数限制怎么更新?
        - 高性能扣减流量包设计怎么做?
        - 流量包数据更新处理---高并发下分布式事务怎么解决

## 方案设计

### 海量数据下每天免费次数怎么更新

免费次数是"按天"概念，不能等用户请求时再去判断+更新，也不能全表一条条 `update`。

- **定时任务 + 分批更新**：每天凌晨 00:00 由调度中心（如 `XXL-Job`）触发，把 `day_used` 重置为 0。海量数据下一次 `update` 会产生大事务、长 binlog、主从延迟，必须分批：

```sql
-- 分批推进，limit 控制单批行数，避免锁表
update traffic set day_used = 0
where id > #{lastId} and id <= #{lastId + 1000}
```

- **分片并行**：`XXL-Job` 的分片广播，按 `account_no % 分片总数` 把账号哈希到多台执行器并行重置，水平扩展执行器就能线性提高重置速度。
- **更省的思路（免重置）**：免费次数不改 DB 行，改用 Redis 按天建 key，`traffic:free:{accountNo}:{yyyyMMdd}`，设置 1 天过期自动清零，DB 只做兜底对账。这样"每天重置"这个动作直接消失了。

### 海量数据付费流量套餐包每天次数限制怎么更新

付费包比免费额度多两个约束：`expired_date` 过期时间和 `total_limit` 总次数，重置逻辑要区分对待。

- **重置前先处理过期**：先扫描 `expired_date < 当天` 的流量包做下架/标记，这部分数据不参与重置，直接归档。
- **增量重置而不是全量**：只重置"昨天真正产生过使用"的流量包。配合 Redis 计数或使用流水表，一天内没被用过的包 `day_used` 本来就是 0，没必要碰，海量数据下能重置的只是活跃子集。
- **重置与扣减的并发冲突**：凌晨重置时用户可能正在压测式扣减，所以重置也走条件更新（`where day_used > 0`），和扣减的原子 SQL 天然互斥，不产生覆盖写。

### 高性能扣减流量包设计怎么做

核心思路：**Redis 预扣减 + DB 异步落库**，热路径上不让请求碰到数据库。

```
请求 → Lua 原子扣 Redis 额度 → 成功 → 放行业务 → 发 MQ → 异步更新 DB
                                  → 失败 → 走 DB 兜底扣减
```

- **Redis 额度同步**：流量包购买/发放时把 `day_limit/day_used/total_limit` 写进 Redis hash，扣减用 Lua 脚本保证"判断 + 扣减"原子完成，不会出现两个请求同时读到剩余 1 次然后都放行。
- **DB 兜底扣减必须是条件更新**，不要"先 select 再 update"（存在超扣）：

```sql
-- 乐观思想，影响行数 = 0 说明额度不足
update traffic set day_used = day_used + 1
where account_no = #{accountNo} and day_used < day_limit
```

- **扣减顺序**：免费额度优先 → 付费包里快过期的先扣，让临近 `expired_date` 的包先被消耗，用户感知最好。
- **降级**：Redis 不可用时直接走 DB 原子扣减，性能下降但正确性不丢。

### 高并发下分布式事务怎么解决

短链新增（业务库）和流量包扣减（营销/额度库）是两个数据源，强一致方案（如 Seata AT）会锁跨库资源，高并发下吞吐崩掉。额度场景允许秒级不一致，用**本地消息表 + MQ 最终一致性**，这正是 `traffic_task` 表存在的原因。

流程：

1. 生产者发送 half 消息（RocketMQ 事务消息）。
2. 执行本地事务：写业务数据 + 插入 `traffic_task`（`lock_state = LOCK`），`message_id` 由 `uk_msg_id` 唯一索引保证防重。
3. 本地事务成功 → commit 消息，消费者开始扣减真实额度；失败 → rollback，消息作废。
4. 消费方扣减成功 → 回调更新任务为 `FINISH`；失败 → 标记 `CANCEL`，回滚生产者侧的预扣额度。
5. **兜底对账**：定时任务扫描长时间停留在 `LOCK` 状态的任务（比如超 1 分钟），回查下游状态做补偿，防止"扣了额度但消息丢了"的悬挂。

关键点：

- **幂等**：消费端重复投递靠 `uk_msg_id` 唯一键拦截，插入冲突即视为已处理，直接 ack。
- **最终一致而非强一致**：扣额度允许短暂不准，靠消息重试 + 定时对账收敛到正确状态，换高并发下的吞吐。