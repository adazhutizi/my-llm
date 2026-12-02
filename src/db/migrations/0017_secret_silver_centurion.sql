CREATE TABLE `admin_group_assignments` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL COMMENT '主键 ID',
	`admin_user_id` bigint unsigned NOT NULL COMMENT '分组管理员 ID(admin_users.id)',
	`group_id` bigint unsigned NOT NULL COMMENT '用户分组 ID(user_groups.id)',
	`created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',
	CONSTRAINT `admin_group_assignments_id` PRIMARY KEY(`id`),
	CONSTRAINT `idx_admin_group_assignments_pair` UNIQUE(`admin_user_id`,`group_id`)
);
--> statement-breakpoint
ALTER TABLE `admin_users` MODIFY `role` enum('admin','super_admin','group_admin') NOT NULL DEFAULT 'admin' COMMENT '角色(admin / super_admin / group_admin)';--> statement-breakpoint
CREATE INDEX `idx_admin_group_assignments_admin` ON `admin_group_assignments` (`admin_user_id`);--> statement-breakpoint
CREATE INDEX `idx_admin_group_assignments_group` ON `admin_group_assignments` (`group_id`);