import { accessDraft } from './management';
import type { Staff } from './policy';

jest.mock('@/lib/db',()=>({db:{}}));
const users:Staff[]=['root','a','b','sales','leaf'].map((id,i)=>({
  id,name:id,role:i<3?'ADMIN':i===3?'SALES':'USER',level:[1,2,2,3,4][i],parentId:[null,'root','root','a','sales'][i],
  sessionVersion:1,staffPolicy:null,ledgerAccess:true,contAccess:true,disabledAt:null,
}));
test('branch policies can narrow but cannot widen or self-grant',()=>{
  const {settings}=accessDraft(users,'a','a');
  expect(()=>accessDraft(users,'a','a',{...settings,policy:{visibility:{customer:'ALL'}}})).toThrow();
  expect(()=>accessDraft(users,'a','a',{...settings,ledgerAccess:false})).toThrow();
  expect(accessDraft(users,'a','a',{...settings,policy:{visibility:{factory:'BRANCH'}}}).visibleOwnerCounts.factory).toBe(3);
});
test('parent changes cannot cross branches or create cycles',()=>{
  const {settings}=accessDraft(users,'a','sales');
  for (const parentId of ['leaf','sales','b','root']) expect(()=>accessDraft(users,'a','sales',{...settings,parentId})).toThrow();
  expect(()=>accessDraft(users,'b','sales')).toThrow();
  expect(accessDraft(users,'root','sales',{...settings,parentId:'b'}).settings.parentId).toBe('b');
});
test('Cont-only preview excludes finance without dropping eligible customers',()=>{
  const {settings}=accessDraft(users,'root','sales');
  const result=accessDraft(users,'root','sales',{...settings,ledgerAccess:false});
  expect(result.visibleOwnerCounts).toMatchObject({finance:0,customer:2});
});

test('preview reflects staff below the administrator and filters branch choices',()=>{
  const {settings,choices}=accessDraft(users,'a','a');
  expect(choices.customer).not.toContain('ALL');
  const narrow=accessDraft(users,'a','a',{...settings,policy:{visibility:{customer:'ADMIN_ONLY'}}});
  expect(narrow.impact.customer).toEqual({employees:2,added:0,removed:3});
  const root=accessDraft(users,'root','root');
  expect(()=>accessDraft(users,'root','root',{...root.settings,ledgerAccess:false})).toThrow();
});
