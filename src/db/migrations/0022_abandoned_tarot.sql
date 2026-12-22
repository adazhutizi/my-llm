ALTER TABLE `request_logs` ADD `image_count` int COMMENT '生图张数（请求的 n，默认 1；NULL=历史行/非图片请求）';--> statement-breakpoint
ALTER TABLE `usage_records` ADD `image_count` int DEFAULT 0 NOT NULL COMMENT '生图张数（桶内累计，按张计费用）';--> statement-breakpoint
ALTER TABLE `virtual_models` ADD `pricing` json COMMENT '计费价格配置，可空（mode=token 按 1M token 单价 input/output/cache；mode=per_image 按张 perImage；currency=CNY|USD）';