---
title: 分析与设计-用户基础相关表
date: 2026-12-28 01:09:10
---



## 用户信息

```sql
CREATE TABLE `charge_user` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `nick_name` varchar(64) NOT NULL,
  `avatar_img` varchar(265) NOT NULL,
  `phone` varchar(11) DEFAULT NULL,
  `email` varchar(64) DEFAULT NULL,
  `authentication` int NOT NULL,
  `vip` int NOT NULL,
  `open_id` varchar(64) DEFAULT NULL,
  `balance` decimal(10,2) NOT NULL,
  `point` int NOT NULL,
  `invite_code` varchar(16) DEFAULT NULL,
  `type` int NOT NULL DEFAULT '0',
  `status` int NOT NULL DEFAULT '0',
  `create_time` datetime NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
```

## 邀请记录表

```sql
CREATE TABLE `charge_invite_record` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `invite_user_id` bigint NOT NULL,
  `notes` varchar(255) DEFAULT NULL,
  `invited_user_id` bigint NOT NULL,
  `invited_time` datetime NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ;

```

