'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { rotateUpstreamKey } from '@/lib/api';
import type { ApiKey } from '@/lib/types';
import { Loader2, KeyRound } from 'lucide-react';

/**
 * 密钥登录用户自助轮换自己一对一密钥的上游凭证（2026-12）。仅换凭证，
 * 绑定服务商不变（换服务商找管理员）；换绑即解除进行中/已预约的借调
 * （后端 clearApiKeyBorrow，与管理员编辑同口径）——target 有借用时显示
 * amber 警告。管理员不走此入口（编辑对话框已有完整换绑）。
 */
export function UpstreamKeyDialog({
  open,
  onOpenChange,
  target,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: ApiKey | null;
  onDone: () => void;
}) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setValue('');
      setError(null);
      setBusy(false);
    }
  }, [open, target]);

  const hasBorrow = target?.borrow?.active || target?.borrow?.scheduled;

  async function handleSave() {
    if (!target) return;
    if (!value.trim()) {
      setError('请输入新的上游 API 密钥');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await rotateUpstreamKey(target.id, value.trim());
      onDone();
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '轮换失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>轮换上游凭证</DialogTitle>
          <DialogDescription>
            为一对一密钥 &quot;{target?.name || target?.keyPrefix}&quot; 更换其自身的上游
            API 密钥；绑定服务商保持不变，换绑后立即生效。粘贴的凭证会自动去除首尾空白。
          </DialogDescription>
        </DialogHeader>

        {hasBorrow && (
          <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
            该密钥当前有{target?.borrow?.active ? '生效中' : '已预约'}的借调：换绑会立即解除借用并恢复使用此处填写的新凭证。
          </div>
        )}

        <div className="space-y-2">
          <Label htmlFor="upstream-key-input">新的上游 API 密钥</Label>
          <Input
            id="upstream-key-input"
            type="password"
            autoComplete="off"
            placeholder="sk-..."
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) void handleSave();
            }}
          />
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button onClick={() => void handleSave()} disabled={busy || !value.trim()}>
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <KeyRound className="mr-2 h-4 w-4" />}
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
