/** @jest-environment node */
import { randomBytes } from 'crypto';
import { confirmContHandover, previewContHandover, handoverAuthority } from './handover';

const mockUsers=['root','a','b'].map((id,i)=>({id,level:i?2:1,role:'ADMIN',parentId:i?'root':null,
  ledgerAccess:true,contAccess:true,staffPolicy:null,sessionVersion:1}));
const mockIntent={findMany:jest.fn(),create:jest.fn(),findUnique:jest.fn(),updateMany:jest.fn()};
const mockAudit=jest.fn();
jest.mock('@/lib/db',()=>({db:{user:{findMany:()=>mockUsers},get mutationIntent(){return mockIntent}}}));
jest.mock('@/lib/audit',()=>({recordAuditEventInTransaction:()=>mockAudit()}));
jest.mock('@/lib/transaction',()=>({runInTransaction:(fn:(tx:unknown)=>unknown)=>fn({mutationIntent:mockIntent})}));

test('response loss resumes original transfer by status; one decision audit, no second execute',async()=>{
  process.env.MUCONT_HANDOVER_BASE_URL='https://example.test';
  process.env.MUCONT_HANDOVER_SERVICE_TOKEN=randomBytes(32).toString('hex');
  const paths:string[]=[];
  const counts={product:1};
  const original=global.fetch;
  global.fetch=jest.fn(async(url,init)=>{
    const action=String(url).split('/').pop()!;
    paths.push(action);
    const {transferId}=JSON.parse(String(init?.body));
    if (action==='execute') throw new Error('synthetic interruption');
    return Response.json(action==='preview'?{transferId,counts,previewHash:'b'.repeat(64)}:
      {schemaVersion:1,transferId,counts,status:'APPLIED'});
  });
  try {
    mockIntent.findMany.mockResolvedValueOnce([]);
    const preview=await previewContHandover('root','a','b');
    const intent=mockIntent.create.mock.calls[0][0].data;
    mockIntent.findUnique.mockResolvedValue(intent);
    mockIntent.updateMany.mockResolvedValueOnce({count:1}).mockResolvedValueOnce({count:0}).mockResolvedValueOnce({count:1});
    const resume=()=>confirmContHandover('root','a','b',preview.requestId,preview.fingerprint);
    await expect(resume()).rejects.toMatchObject({status:409});
    await expect(resume()).resolves.toMatchObject({status:'APPLIED'});
    await expect(confirmContHandover('root','b','a',preview.requestId,preview.fingerprint)).rejects.toMatchObject({status:409});
    expect(paths).toEqual(['preview','execute','status']);
    expect(mockAudit).toHaveBeenCalledTimes(1);
  } finally {
    global.fetch=original;
    delete process.env.MUCONT_HANDOVER_BASE_URL;
    delete process.env.MUCONT_HANDOVER_SERVICE_TOKEN;
  }
});

test('a branch cannot delegate to a lower level or another branch',()=>{
  const users = [
    ...mockUsers.map(user=>({...user,role:'ADMIN' as const,disabledAt:null,name:user.id})),
    {...mockUsers[1],id:'sales',role:'SALES' as const,level:3,parentId:'a',name:'sales',disabledAt:null},
    {...mockUsers[1],id:'leaf',role:'USER' as const,level:4,parentId:'sales',name:'leaf',disabledAt:null},
  ];
  expect(()=>handoverAuthority(users,'a','sales','leaf')).toThrow();
  expect(()=>handoverAuthority(users,'a','sales','b')).toThrow();
  expect(handoverAuthority(users,'a','sales','a')).toHaveLength(64);
  expect(handoverAuthority(users,'root','sales','a')).toHaveLength(64);
});
