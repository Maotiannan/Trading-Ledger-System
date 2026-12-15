import { getHierarchyScope } from './user-hierarchy';

jest.mock('@/lib/db', () => ({ db: {} }));

const nodes = [
  {id:'root', role:'ADMIN', level:1, parentId:null},
  {id:'branch', role:'ADMIN', level:2, parentId:'root'},
  {id:'peer', role:'ADMIN', level:2, parentId:'root'},
  {id:'sales', role:'SALES', level:3, parentId:'branch'},
  {id:'leaf', role:'USER', level:4, parentId:'sales'},
];
const client = {user:{findMany:jest.fn().mockResolvedValue(nodes)}} as unknown as Parameters<typeof getHierarchyScope>[1];

test('legacy owner visibility does not include ancestors or peers', async () => {
  const stale = {id:'branch',level:1};
  const scope = await getHierarchyScope(stale, client);
  expect(scope.ownerVisibleIds).toEqual(new Set(['branch','sales','leaf']));
  expect((await getHierarchyScope({id:'root'},client)).ownerVisibleIds.size).toBe(nodes.length);
  expect((await getHierarchyScope({id:'leaf'},client)).ownerVisibleIds).toEqual(new Set(['leaf']));
});
