'use client';

import { useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { getApiErrorMessage } from '@/components/workspace/api/client';

export function ResetPasswordDialog({ email, tx, onClose, onReset }: {
  email: string;
  tx: (zh: string, en: string) => string;
  onClose: () => void;
  onReset: (password: string) => Promise<void>;
}) {
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlight.current || password.length < 8) return;
    inFlight.current = true;
    setSubmitting(true);
    setError('');
    try {
      await onReset(password);
      onClose();
    } catch (error) {
      setError(getApiErrorMessage(error, tx('重置密码失败，请重试。', 'Could not reset the password. Try again.')));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !inFlight.current) onClose(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{tx('重置密码', 'Reset password')}</DialogTitle>
          <DialogDescription className="break-all">{email}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="managed-user-new-password">{tx('新密码', 'New password')}</Label>
            <Input id="managed-user-new-password" type="password" autoComplete="new-password"
              value={password} onChange={event => { setPassword(event.target.value); setError(''); }}
              required minLength={8} disabled={submitting} aria-describedby="managed-user-password-hint" />
            <p id="managed-user-password-hint" className="text-sm text-muted-foreground">
              {tx('请输入至少 8 位字符。', 'Use at least 8 characters.')}
            </p>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>{tx('取消', 'Cancel')}</Button>
            <Button type="submit" disabled={submitting || password.length < 8}>
              {submitting ? tx('正在重置…', 'Resetting…') : tx('重置密码', 'Reset password')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
