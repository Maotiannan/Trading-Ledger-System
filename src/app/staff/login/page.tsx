import { AccountForm } from '../account-form';

export default async function Page({searchParams}:{
  searchParams:Promise<Record<string,string|string[]|undefined>>
}) {
  const params=await searchParams;
  const authorization=Object.fromEntries(['client_id','state','code_challenge_method','code_challenge'].map(key=>
    [key,typeof params[key]==='string'?params[key]:'']));
  return <AccountForm authorization={authorization} failed={params.failed==='1'} />;
}
