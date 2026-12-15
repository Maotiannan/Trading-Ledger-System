'use client';

import { useLocale } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

export function AccountForm({ change=false, authorization={}, failed=false, done=false }: {change?:boolean; authorization?:Record<string,string>; failed?:boolean; done?:boolean}) {
  const zh=useLocale()==='zh';
  const title=change ? (zh?'修改密码':'Change password') : (zh?'登录 MuCont':'Sign in to MuCont');
  return <main className="mx-auto max-w-md px-4 py-16">
    <Card><CardHeader><CardTitle>{title}</CardTitle></CardHeader><CardContent>
      {done? <p role="status">{zh?'密码已修改，请重新登录。':'Password changed. Please sign in again.'}</p> :
        <form method="post" action={change?'/api/staff/password':'/api/staff/login'} className="grid gap-4">
          {Object.entries(authorization).map(([key,value])=><input key={key} name={key} type="hidden" value={value}/>)}
          {!change && <label>{zh?'邮箱':'Email'}<Input name="email" type="email" autoComplete="username" required /></label>}
          <label>{zh?'当前密码':'Current password'}<Input type="password" name={change?'oldPassword':'password'} autoComplete="current-password" required /></label>
          {change && <label>{zh?'新密码（至少 8 位）':'New password (8+ characters)'}<Input type="password" name="newPassword" autoComplete="new-password" minLength={8} required /></label>}
          {failed && <p role="alert">{zh?'请核对密码或重新登录授权账号。':'Check your password or sign in again with an authorized account.'}</p>}
          <Button type="submit">{title}</Button>
        </form>}
    </CardContent></Card>
  </main>;
}
