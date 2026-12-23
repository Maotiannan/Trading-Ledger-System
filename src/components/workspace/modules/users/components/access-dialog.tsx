'use client';

import {useEffect,useState} from 'react';
import type {User} from '@/lib/store';
import type {accessDraft} from '@/lib/staff/management';
import {apiCall,getApiErrorMessage} from '@/components/workspace/shared';
import {Button} from '@/components/ui/button';
import {Dialog,DialogContent,DialogDescription,DialogFooter,DialogHeader,DialogTitle} from '@/components/ui/dialog';

type Draft=ReturnType<typeof accessDraft>;
const names:Record<string,string>={productCategory:'产品分类',factory:'工厂',piTemplate:'PI 模板',contractTemplate:'合同模板',
  packingTemplate:'装箱单模板',letterhead:'公司抬头',seal:'印章',product:'产品',customer:'客户',pi:'PI',contract:'合同',
  packing:'码单',worklist:'配货',shipment:'出货',invoice:'发票',billOfLading:'提单',finance:'财务'};
const scopes:Record<string,string>={ADMIN_ONLY:'仅管理员',OWNER_UP:'负责人及上级',TREE:'本人及上下级',BRANCH:'所属分支',ALL:'全部获准人员'};

export function AccessDialog({target,users,tx,close,reload}:{target:User;users:User[];tx:(zh:string,en:string)=>string;close:()=>void;reload:()=>Promise<void>}) {
  const [draft,setDraft]=useState<Draft|null>(null);
  const [ready,setReady]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  useEffect(()=>{
    let active=true;
    void apiCall('auth',{method:'POST',body:JSON.stringify({action:'staff-read',userId:target.id})}).then(result=>{
      if(!result.success) throw result;
      if(active) setDraft(result.data);
    }).catch(()=>{if(active)setError('Access denied');});
    return ()=>{active=false};
  },[target.id]);
  const settings=draft?.settings;
  function change(values:Partial<Draft['settings']>){
    if (!draft) return;
    setReady(false); setError('');
    setDraft({...draft,settings:{...draft.settings,...values}});
  }
  async function submit(){
    if (!draft || busy) return;
    setBusy(true);setError('');
    try {
      const result=await apiCall('auth',{method:'POST',body:JSON.stringify({action:ready?'staff-save':'staff-preview',userId:target.id,settings,revision:draft.revision})});
      if (!result.success) throw result;
      if (ready) { close(); await reload(); }
      else {setDraft(result.data);setReady(true);}
    } catch(e){setError(getApiErrorMessage(e,tx('权限更新失败','Access update failed')));}
    finally {setBusy(false);}
  }
  return <Dialog open onOpenChange={open=>{if(!open&&!busy)close()}}>
    <DialogContent className="max-h-[90dvh] overflow-auto sm:max-w-2xl">
      <DialogHeader><DialogTitle>{target.name || target.email} · {tx('访问权限','Access')}</DialogTitle>
        <DialogDescription>{tx('保存会注销该账号的旧会话。预览显示受影响员工数及可见关系增减，不包含业务内容。','Saving revokes prior sessions. Preview counts affected staff and visibility changes.')}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert">{error}</p>}
      {draft && settings && <fieldset disabled={busy} className="space-y-3">
        {draft.canEditAccount && <div className="flex flex-wrap gap-4">
          {(['ledgerAccess','contAccess','collaborationExplicit'] as const).map(site=><label key={site}><input type="checkbox" disabled={draft.factory || (site==='collaborationExplicit' && !draft.canGrantCollaboration)} checked={settings[site]} onChange={e=>change({[site]:e.target.checked})}/> {site==='collaborationExplicit'?tx('独立协作权限','Independent collaboration'):site==='ledgerAccess'?'MuLedger':'MuCont'}</label>)}
          <p className="w-full text-sm">{draft.factory?tx('外部工厂仅可使用协作系统','Factory: collaboration only'):
            settings.contAccess?tx('随 MuCont 开通协作。独立授权在撤销 MuCont 后保留。','MuCont includes collaboration. Independent access survives revocation of MuCont.'):
            settings.collaborationExplicit?tx('协作已独立开通','Independent collaboration access'):tx('协作未开通','No collaboration access')}</p>
          <label>{tx('上级','Manager')} <select value={settings.parentId??''} onChange={e=>change({parentId:e.target.value})}>
            {users.filter(u=>!u.disabledAt && (u.level??4)<(target.level??4)).map(u=><option key={u.id} value={u.id}>{u.name||u.email}</option>)}
          </select></label>
        </div>}
        <Button variant="outline" onClick={()=>change({policy:draft.canEditScope?{features:settings.policy.features}:{visibility:settings.policy.visibility}})}>{tx('恢复默认','Restore defaults')}</Button>
        {draft.resources.map(key=><div key={key} className="flex flex-wrap items-center justify-between gap-2 border-t py-2">
          <span>{tx(names[key]??key,key)} {ready && <small className="block">{draft.impact[key].employees} {tx('人受影响','affected')} · +{draft.impact[key].added} / -{draft.impact[key].removed}</small>}</span>
          {draft.canEditScope && <select aria-label={tx(names[key],key)} value={settings.policy.visibility?.[key]??''}
            onChange={e=>{
              const visibility={...settings.policy.visibility};
              if(e.target.value) visibility[key]=e.target.value as Draft['scopes'][number];
              else delete visibility[key];
              change({policy:{...settings.policy,visibility}});
            }}>
            <option value="">{tx('默认 / 继承','Default / inherit')}</option>
            {draft.choices[key].map(scope=><option key={scope} value={scope}>{tx(scopes[scope],scope)}</option>)}
          </select>}
          {draft.canEditAccount && <div className="flex gap-3">{['read','write','issue'].map((verb,i)=>{
            const feature=key+'.'+verb, features=settings.policy.features??draft.template;
            return <label key={feature}><input type="checkbox" aria-label={feature} checked={features.includes(feature)}
              onChange={e=>change({policy:{...settings.policy,features:e.target.checked?[...features,feature]:features.filter(f=>f!==feature)}})}/> {tx(['查看','修改','签发'][i],verb)}</label>
          })}</div>}
        </div>)}
      </fieldset>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={close}>{tx('取消','Cancel')}</Button>
        <Button disabled={!draft||busy||(!settings?.ledgerAccess && !settings?.contAccess && !settings?.collaborationExplicit)} onClick={submit}>{ready?tx('确认保存','Confirm save'):tx('预览','Preview')}</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}
