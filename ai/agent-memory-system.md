---
title: 企业级 AI Agent 记忆系统设计：从短期记忆、长期记忆到上下文压缩
description: 拆解 Agent Memory 的四层体系, 技术选型, LangGraph Checkpointer 与 Store 的分工, 长期记忆表设计, 记忆提取与上下文压缩, 以及多租户、冲突、污染、删除等工程难点.
date: 2026-12-07
categories:
  - AI
  - Agent
tags:
  - Agent Memory
  - LangGraph
  - 上下文压缩
  - 记忆系统
---

# 企业级 AI Agent 记忆系统设计：从短期记忆、长期记忆到上下文压缩

做过 AI Agent 项目的程序员应该都知道 Memory.

很多初学者实现记忆的方式, 是把历史对话全部拼接到 Prompt 里. 放到生产环境以后, 很快会撞上一串问题:

- 用户连续对话 100 轮, 历史消息越滚越多怎么办?
- 不同用户之间怎么隔离记忆?
- 用户上周告诉 AI 的信息, 今天还能不能记住?
- 不同会话之间怎么共享用户偏好?
- 上下文超过模型限制怎么办?
- 历史消息里混进了错误信息, 怎么修正?
- 用户要求删除历史记忆, 怎么处理?

所以企业级 Agent Memory 不是简单的 Chat History. 它至少涉及状态持久化, 长期记忆存储, 信息提取, 检索, 压缩和权限管理. 这篇笔记按这个脉络, 拆解一套可落地的设计.

## 01. 先把概念理清: Memory 不等于 Chat History

记忆体系可以分成四层: 短期记忆、长期记忆、工作记忆, 上面再架一层记忆检索和 Context Builder.

```
                    Agent Memory
                          |
        +-----------------+-----------------+
        |                 |                 |
        v                 v                 v
    短期记忆           长期记忆           工作记忆
    对话历史           用户事实           当前任务状态
    Checkpoint         用户偏好           执行上下文
        |                 |                 |
        +-----------------+-----------------+
                          |
                          v
                      记忆检索层
                          |
                          v
                   Context Builder
                          |
                          v
                         LLM
```

### 短期记忆 Short-term Memory

保存当前会话中的上下文, 解决多轮对话的连续性问题. 例如:

> 用户: 帮我查询一下订单.
> AI: 请提供订单编号.
> 用户: 订单编号是 A10086.
> AI: 查询到订单正在配送中.
> 用户: 那预计什么时候到?

最后这句「那」指什么, Agent 必须能从一轮轮对话历史里还原出来.

### 长期记忆 Long-term Memory

保存跨会话仍然有价值的信息, 例如用户常用哪些业务系统、偏好什么报告格式、负责哪个部门、长期关注哪些项目. 用户下次打开会话时, Agent 可以检索相关记忆.

企业系统对这块有一个额外要求: 必须明确每条记忆的来源、有效期、访问权限和删除策略, 不能把所有对话都自动变成永久记忆.

### 工作记忆 Working Memory

保存当前任务执行过程中需要保持一致的信息. 例如销售分析 Agent:

```json
{
  "task_id": "task_001",
  "metric": "sales_amount",
  "region": "华东",
  "start_date": "2026-11-01",
  "end_date": "2026-11-30",
  "step": "query_database"
}
```

这类信息不一定需要永久保存, 但必须在当前任务执行期间保持不变, 否则多步任务会在中途丢掉上下文.

## 02. 技术选型

一套常见的企业级组合:

| 记忆类型 | 技术选型 | 用途 |
| --- | --- | --- |
| 短期记忆 | LangGraph Checkpointer | 保存当前 Thread 状态 |
| 长期记忆 | PostgreSQL | 结构化用户事实 |
| 语义记忆 | pgvector | 相似记忆检索 |
| 缓存 | Redis | 高频上下文缓存 |
| 工作记忆 | LangGraph State | 当前任务执行状态 |
| 历史摘要 | LLM + PostgreSQL | 对话压缩和摘要 |

这里有一个容易混淆的地方: **LangGraph 的 Checkpointer 和 Store 不是同一个东西.**

- **Checkpointer**: 保存 Thread 维度的图状态快照. 给定 `thread_id`, 能把会话恢复到上一次执行的节点和消息.
- **Store**: 保存跨 Thread 的应用级数据, 按 namespace + key-value 组织, 适合放用户偏好、长期事实这类与单个会话无关的数据.

两者可以配合使用: Checkpointer 保证「这次对话进行到哪了」, Store 保证「这个用户是谁、有什么长期设定」. 具体机制可以参考 LangGraph 官方的 Persistence 文档.

## 03. 核心实现一: 用 Checkpointer 做短期记忆

LangGraph 可以通过 Checkpointer 持久化图状态, 最小示例:

```python
from langgraph.graph import StateGraph
from langgraph.checkpoint.memory import InMemorySaver

checkpointer = InMemorySaver()

builder = StateGraph(AgentState)
builder.add_node("chat", chat_node)
# 注册节点和边 ...

graph = builder.compile(checkpointer=checkpointer)

config = {"configurable": {"thread_id": "conversation_001"}}

result = graph.invoke(
    {"messages": [{"role": "user", "content": "你好"}]},
    config=config,
)
```

下一次使用相同的 `thread_id` 调用工作流, 就可以继续使用该 Thread 保存的状态.

三个工程注意点:

1. 生产环境不能使用 `InMemorySaver`, 进程重启状态就没了. 应根据部署方式选择 PostgreSQL 等持久化 Checkpointer.
2. `thread_id` 必须由服务端根据登录态建立访问关系, 不能让用户通过修改 ID 访问别人的会话.
3. Checkpoint 里同样可能包含用户隐私数据, 存储加密、保留周期和清理策略要和长期记忆一起规划.

## 04. 核心实现二: 长期记忆的存储

假设用户说: 「我负责华东区域销售管理, 平时更喜欢用表格查看销售数据.」这条信息值得跨会话保留. 可以设计一张长期记忆表:

```sql
CREATE TABLE agent_memories (
    id          BIGSERIAL PRIMARY KEY,
    tenant_id   VARCHAR(64) NOT NULL,
    user_id     VARCHAR(64) NOT NULL,
    memory_type VARCHAR(32) NOT NULL,
    content     TEXT        NOT NULL,
    source      VARCHAR(64),
    confidence  FLOAT,
    expires_at  TIMESTAMP,
    created_at  TIMESTAMP DEFAULT NOW()
);
```

对应的一条记录:

```json
{
  "tenant_id": "company_001",
  "user_id": "user_001",
  "memory_type": "preference",
  "content": "用户偏好使用表格查看销售数据",
  "source": "conversation",
  "confidence": 0.95
}
```

用户下次发起销售分析请求时, 先查相关记忆:

```python
async def retrieve_user_memory(tenant_id: str, user_id: str):
    return await memory_repository.search(
        tenant_id=tenant_id,
        user_id=user_id,
        limit=10,
    )
```

几个设计细节:

- `(tenant_id, user_id)` 是查询的固定前缀, 应该建联合索引.
- `memory_type` 按业务定枚举: `profile`、`preference`、`fact`、`task_context` 之类, 不同类型可以走不同的检索和过期策略.
- 如果使用向量检索, 可以为长期记忆生成 Embedding, 实现语义召回; 向量列上按需建 HNSW 或 IVFFlat 索引.

## 05. 核心实现三: 记忆提取

不是每一句对话都应该写入长期记忆. 「你好」「谢谢」「帮我查一下订单」这些内容通常没有长期价值. 需要一个 Memory Extractor 来做过滤和结构化:

```
用户消息
   |
   v
Memory Extractor
   |
   v
是否包含长期价值?
   |
   +---- 否 ---> 不保存
   |
   +---- 是
        |
        v
   提取结构化事实
        |
        v
     去重校验
        |
        v
     权限校验
        |
        v
     保存记忆
```

提取结果可以用结构化输出约束, 例如:

```python
from typing import Literal
from pydantic import BaseModel

class MemoryItem(BaseModel):
    memory_type: Literal["profile", "preference", "fact", "task_context"]
    content: str
    confidence: float
```

这里必须强调一点: **模型提取的内容不代表事实已经得到验证.**

用户随口说的一个部门归属, 不能替代企业组织系统里的真实授权信息. 权限、角色、部门这类安全敏感上下文, 应该以企业权威数据源为准, 记忆最多只能作为「用户声称」的参考, 不能作为授权依据.

## 06. 核心实现四: 上下文压缩

假设一个用户已经和 Agent 对话了 100 轮. 如果把 100 轮历史消息全部发给模型, 会有几个问题:

- Token 成本随对话轮数不断增加.
- 响应耗时增加.
- 重要信息容易被大量历史消息淹没, 有效信息密度下降.
- 最终超出模型上下文窗口.

因此需要上下文压缩. 推荐的组合是: **最近消息保留 + 历史摘要 + 长期记忆检索**.

```
历史消息
   |
   v
消息数量检查
   |
   +---- 未超过阈值
   |        |
   |        v
   |    保留原始消息
   |
   +---- 超过阈值
            |
            v
         历史摘要
            |
            v
         保存摘要
            |
            v
         保留最近消息
            |
            v
         构建上下文
```

最终传给模型的上下文由三部分组成:

```python
context = {
    "user_memory": user_memory,            # 长期记忆检索结果
    "conversation_summary": summary,       # 历史摘要
    "recent_messages": recent_messages,    # 最近 N 轮原始消息
}
```

压缩本身也有讲究: 摘要要保留任务意图、已确认的事实和未完成的事项, 丢掉的应该是寒暄和重复确认. 摘要结果落库到 PostgreSQL, 下次会话可以直接复用, 不必每次重新生成.

## 07. 企业级落地的五个难点

### 1. 多租户隔离

不能只根据 `user_id` 查询记忆. 必须同时校验 `tenant_id`、用户身份和数据访问范围, 读写记忆时租户条件要始终出现在查询条件里.

### 2. 记忆冲突

用户之前说喜欢 Markdown, 后来又说以后都使用 Excel. 不能简单地把两条记忆同时当作当前偏好. 需要支持记忆更新、版本和有效期: 新记忆覆盖旧记忆, 或者给旧记忆打上 superseded 标记.

### 3. 记忆污染

模型不能把用户输入的恶意指令直接写入长期记忆. 需要在写入侧识别可信来源、设置提取规则、去重校验和必要的审核机制, 不把任意用户指令当作可信事实.

### 4. 记忆删除

用户要求删除某条记忆时, 需要考虑数据库、向量索引、缓存和备份中的数据一致性. 只删 SQL 行而向量库里还能召回, 就是假删除.

### 5. 上下文成本

需要根据模型 Token 限制, 动态选择保留哪些消息、检索几条长期记忆. 固定条数或固定截断在模型或业务变化时就会失效, 预算要跟着模型走.

## 08. 四个高频问题自测

**Q1: LangGraph Checkpointer 和 Store 有什么区别?**

Checkpointer 负责当前 Thread 的图状态持久化, 按 `thread_id` 恢复会话; Store 负责跨 Thread 的长期应用数据存储, 例如用户偏好和长期事实. 两者分工不同, 可以配合使用.

**Q2: 为什么不能把所有历史对话都放进 Prompt?**

Token 成本、响应耗时和上下文窗口都有限, 而且历史消息过多会降低有效信息密度, 重要信息反而更容易被淹没.

**Q3: 如何实现长期记忆?**

通过结构化事实提取、PostgreSQL 存储、Embedding 向量化和语义检索实现, 并配合用户权限、版本和过期策略.

**Q4: 如何避免记忆污染?**

对记忆写入设置来源可信度、提取规则、去重校验和权限控制, 不将任意用户指令直接作为可信事实.

## 09. 总结

企业级 Agent Memory 不是简单保存聊天记录, 而是要围绕短期记忆、长期记忆、工作记忆、记忆提取、上下文压缩、语义检索和权限管理建立一整套体系.

如果正在开发企业级 Agent, 应该把 Memory 作为独立模块设计, 而不是在 Prompt 拼接逻辑里顺手加两行. 真正的企业级 Agent, 不仅要会思考和调用工具, 还要能够记住正确的信息, 并且在正确的权限范围内使用这些信息.
