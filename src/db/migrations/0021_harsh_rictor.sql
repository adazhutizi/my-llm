CREATE TABLE `admin_api_tokens` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL COMMENT '行 id',
	`name` varchar(100) NOT NULL COMMENT '备注名（对接系统名）',
	`token_prefix` varchar(20) NOT NULL COMMENT '展示用密钥前缀（前 12 字符）',
	`token_secret` varchar(100) NOT NULL COMMENT '密钥明文（sensitive：禁止查询）',
	`access_level` enum('readonly','readwrite') NOT NULL COMMENT '权限档位：readonly=只读（仅 GET/HEAD），readwrite=读写',
	`scopes` json NOT NULL COMMENT '资源白名单数组（/admin/<资源> 第一段，如 users、api-keys、usage）',
	`status` enum('active','revoked') NOT NULL DEFAULT 'active' COMMENT '状态：active=生效，revoked=已撤销',
	`last_used_at` datetime COMMENT '最后使用时间，可空',
	`expires_at` datetime COMMENT '过期时间，空=永不过期',
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
	`updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
	CONSTRAINT `admin_api_tokens_id` PRIMARY KEY(`id`),
	CONSTRAINT `admin_api_tokens_token_secret_unique` UNIQUE(`token_secret`)
);
