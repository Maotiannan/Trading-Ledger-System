import { canWriteCredit, directoryOptions, allowsRead, staffSnapshot, type Staff } from './policy';

function row(id:string,level:number,parentId:string|null):Staff {
  return {id,level,parentId,name:id,role:level<3?'ADMIN':level===3?'SALES':'USER',disabledAt:null,sessionVersion:1,
    ledgerAccess:true,contAccess:true,staffPolicy:null};
}
const rows=[row('root',1,null),row('a',2,'root'),row('b',2,'root'),row('x',3,'a'),row('y',3,'b'),row('z',4,'x')];

test('downward ownership is not ancestor visibility',()=>{
  const x=staffSnapshot(rows,'x')!;
  expect(x.ownerVisibleIds).toEqual(['x','z']);
  expect(x.ancestorIds).toEqual(['a','root']);
  expect(allowsRead(x,'customer','a')).toBe(false);
  expect(allowsRead(x,'customer','y')).toBe(false);
  expect(allowsRead(x,'factory','y')).toBe(true);
  expect(allowsRead(x,'product','y')).toBe(false);
  expect(allowsRead(x,'factory','unknown')).toBe(false);
});
test('credit write requires both site grants, finance/customer write features and owner scope',()=>{
  const admin=staffSnapshot(rows,'a')!;
  expect(canWriteCredit(admin,'x')).toBe(true);
  expect(canWriteCredit(admin,'root')).toBe(false);
  expect(canWriteCredit(admin,'y')).toBe(false);
  expect(canWriteCredit({...admin,ledgerAccess:false},'x')).toBe(false);
  expect(canWriteCredit({...admin,contAccess:false},'x')).toBe(false);
  for (const denied of ['customer.read','customer.write','finance.read','finance.write']) {
    expect(canWriteCredit({...admin,features:admin.features.filter(f=>f!==denied)},'x')).toBe(false);
  }
  const sales={...staffSnapshot(rows,'x')!,features:admin.features};
  expect(canWriteCredit(sales,'x')).toBe(false);
  expect(canWriteCredit(sales,'x',true)).toBe(true);
  expect(canWriteCredit(sales,'z',true)).toBe(false);
  expect(canWriteCredit({...staffSnapshot(rows,'z')!,features:admin.features},'z',true)).toBe(false);
});
test('only the target branch can narrow the global rule',()=>{
  const list=rows.map(u=>u.id==='b'?{...u,staffPolicy:{visibility:{factory:'BRANCH',product:'ALL'}}}:u);
  const x=staffSnapshot(list,'x')!;
  expect(allowsRead(x,'factory','y')).toBe(false);
  expect(allowsRead(x,'factory','z')).toBe(true);
  expect(allowsRead(x,'product','y')).toBe(false);
  expect(allowsRead(staffSnapshot(list,'root')!,'product','y')).toBe(true);
});
test('Cont-only excludes finance, inactive and orphan users cannot get snapshots',()=>{
  expect(staffSnapshot(rows.map(u=>({...u,ledgerAccess:false})),'x')!.features).not.toContain('finance.read');
  expect(staffSnapshot(rows.map(u=>({...u,disabledAt:new Date()})),'x')).toBeNull();
  expect(staffSnapshot(rows.map(u=>({...u,contAccess:false})),'x')).toBeNull();
  expect(staffSnapshot(rows.slice(1),'x')).toBeNull();
});

test('historical Cont custody does not grant access to original Ledger customers', () => {
  const branch = staffSnapshot(rows, 'b')!;
  expect(allowsRead(branch, 'invoice', 'b')).toBe(true);
  expect(allowsRead(branch, 'customer', 'root')).toBe(false);
  expect(allowsRead(branch, 'customer', 'x')).toBe(false);
  expect(allowsRead(branch, 'customer', 'y')).toBe(true);
});

test('delegated product grants use the actual owner subtree, not the acting admin subtree',()=>{
  const list = [...rows,row('sibling',3,'a'),{...row('inactive',4,'x'),disabledAt:new Date()},
    {...row('ledger-only',4,'x'),contAccess:false}];
  const viewer=staffSnapshot(list,'a')!;
  expect(directoryOptions(list,viewer,'','x')).toEqual([
    {userId:'z',displayName:'z',eligible:true},
    {userId:'inactive',displayName:'inactive',eligible:false},
    {userId:'ledger-only',displayName:'ledger-only',eligible:false},
  ]);
  expect(directoryOptions(list,staffSnapshot(list,'x')!,'Z','x')).toHaveLength(1);
  expect(directoryOptions(list,viewer,'','y')).toBeNull();
  expect(directoryOptions(list,viewer,'','unknown')).toBeNull();
  expect(directoryOptions(list,viewer,'')).toHaveLength(list.length);
});
