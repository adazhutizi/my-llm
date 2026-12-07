CREATE TABLE `borrow_requests` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL COMMENT '行 id',
	`requester_user_id` bigint unsigned NOT NULL COMMENT '申请者用户 id（发起借用的人）',
	`target_key_id` bigint unsigned NOT NULL COMMENT '申请者的一对一密钥 id（借调落在它上面）',
	`source_key_id` bigint unsigned NOT NULL COMMENT '被借用的一对一密钥 id（凭证来源，其主人为审批人）',
	`status` enum('pending','approved','rejected','cancelled','terminated') NOT NULL DEFAULT 'pending' COMMENT '状态：pending=待处理，approved=已同意，rejected=已拒绝，cancelled=申请者已取消，terminated=同意后提前结束',
	`note` varchar(200) COMMENT '申请说明，可空',
	`reply_note` varchar(200) COMMENT '处理回复，可空',
	`start_at` datetime COMMENT '期望开始时间（空=同意后立即开始），可空',
	`expires_at` datetime NOT NULL COMMENT '到期时间（到期自动回退原凭证）',
	`handled_at` datetime COMMENT '处理时间，可空',
	`handled_by` bigint unsigned COMMENT '处理人用户 id，可空',
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '申请时间',
	`updated_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',
	CONSTRAINT `borrow_requests_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_borrow_requests_requester` ON `borrow_requests` (`requester_user_id`);--> statement-breakpoint
CREATE INDEX `idx_borrow_requests_source_key` ON `borrow_requests` (`source_key_id`);--> statement-breakpoint
CREATE INDEX `idx_borrow_requests_status` ON `borrow_requests` (`status`);