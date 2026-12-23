import { canHandOver, collaborationScope, representsStaff, type Person } from './collaboration-policy';
import { directoryOptions, staffSnapshot } from './policy';
import { accessDraft } from './management';
import sample from '../../../tests/fixtures/collaboration-staff-v1.json';

jest.mock('@/lib/db',()=>({db:{}}));
function staff(id:string, parentId:string|null, level:number):Person {
  return {id,email:id,name:id,level,parentId,role:level<=2?'ADMIN':'USER',sessionVersion:1,staffPolicy:null,disabledAt:null,
    ledgerAccess:level<=2,contAccess:true,collaborationFactory:false,collaborationExplicit:false,
    collaborationLegacyId:null,collaborationLogin:null};
}
const root=staff('root',null,1);
const manager={...staff('manager','root',2),collaborationLegacyId:'legacy-manager'};
const people=[root,manager,staff('staff-a','manager',4),staff('staff-b','manager',4),
  {...staff('documents','manager',4),contAccess:false,collaborationExplicit:true,collaborationLegacyId:'legacy-documents'},
  {...staff('factory','manager',4),contAccess:false,collaborationExplicit:true,collaborationFactory:true,collaborationLegacyId:'legacy-factory'}];
test('synthetic v1 examples reflect actual site access, separately from the Cont projection',()=>{
  for(const expected of sample.snapshots){
    const value=collaborationScope(people,expected.userId)!.snapshot;
    expect(value).not.toHaveProperty('customerIds');
    expect(value).not.toHaveProperty('contStaff');
    expect({...value,directoryRevision:expected.directoryRevision,ownerVisibleIds:value.ownerVisibleIds.sort()})
      .toEqual({...expected,ownerVisibleIds:[...expected.ownerVisibleIds].sort()});
  }
});
test('Cont receives its original employee policy only for Cont-authorized employees',()=>{
  const users=people.map(representsStaff);
  expect(directoryOptions(users,staffSnapshot(users,'manager')!,'factory')).toEqual([]);
  for(const expected of sample.contIntrospection){
    const s=staffSnapshot(people.map(representsStaff),expected.userId);
    if (!s || !expected.contStaff) {
      expect(s).toBeNull();
      expect(expected.contStaff).toBeNull();
      expect(expected.customerIds).toEqual([]);
      continue;
    }
    expect(expected.contStaff.directoryRevision).not.toBe(expected.directoryRevision);
    expect(s).toMatchObject({userId:expected.userId,sessionVersion:expected.sessionVersion,contAccess:true});
    expect({...s,directoryRevision:expected.contStaff.directoryRevision,ownerVisibleIds:s.ownerVisibleIds.sort()})
      .toEqual({...expected.contStaff,ownerVisibleIds:[...expected.contStaff.ownerVisibleIds].sort()});
  }
});
test('a factory change revises the collaboration directory but not the Cont employee directory',()=>{
  const changed=people.map(row=>row.collaborationFactory?{...row,sessionVersion:row.sessionVersion+1}:row);
  const view=(rows:Person[])=>({
    outer:collaborationScope(rows,'staff-a')!.snapshot,
    inner:staffSnapshot(rows.map(representsStaff),'staff-a')!,
  });
  const before=view(people), after=view(changed);
  expect(before.outer.directoryRevision).not.toBe(before.inner.directoryRevision);
  expect(after.outer.directoryRevision).not.toBe(before.outer.directoryRevision);
  expect(after.inner).toEqual(before.inner);
  expect(after.outer.userId).toBe(after.inner.userId);
  expect(after.outer.sessionVersion).toBe(after.inner.sessionVersion);
});
test('factory and orphan cannot inherit a broader site; no empty site combination',()=>{
  const f=people.at(-1)!;
  for(const patch of [{ledgerAccess:true},{contAccess:true},{parentId:'missing'},{disabledAt:new Date()}]){
    expect(collaborationScope([...people.slice(0,-1),{...f,...patch}],f.id)).toBeNull();
  }
  const {settings}=accessDraft(people,'root',f.id);
  for(const patch of [{ledgerAccess:true},{contAccess:true},{collaborationExplicit:false}]){
    expect(()=>accessDraft(people,'root',f.id,{...settings,...patch})).toThrow();
  }
  expect(()=>accessDraft(people,'manager','manager',{...accessDraft(people,'manager','manager').settings,collaborationExplicit:true})).toThrow();
});
test('collaboration-only active recipient and disabled source can be handed over, not across branches',()=>{
  const rows=[...people,staff('other','root',4)].map(p=>p.id==='staff-a'?{...p,disabledAt:new Date()}:p);
  const live=collaborationScope(rows,'manager')!;
  expect(canHandOver(live,'staff-a','documents')).toBe(true);
  for(const id of ['staff-a','other','factory','missing'])expect(canHandOver(live,'documents',id)).toBe(false);
  expect(canHandOver(collaborationScope(rows,'documents')!,'staff-a','documents')).toBe(false);
});
