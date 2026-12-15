import { matchStaffOrder } from './customer-match';
import fixture from '../../../tests/fixtures/staff-v1.json';

test('ordinary PI uses visible registered aliases, deduplicating by customer only', async () => {
  const sample = fixture.backchannel.piOrderMatch;
  const findMany = jest.fn();
  const tx = {customerOrderName:{findMany}};
  const customer = {...sample.response.customers[0], phone:'private',credit:123};
  const lookup = (owners:string[])=>matchStaffOrder(tx,owners,sample.request.orderNo);
  expect(await lookup([])).toEqual(sample.none);
  expect(findMany).not.toHaveBeenCalled();
  findMany.mockResolvedValueOnce([{customer},{customer}]);
  expect(await lookup(['sales-b'])).toEqual(sample.response);
  expect(findMany.mock.calls[0][0].where.customer).toEqual({ownerId:{in:['sales-b']}});
  expect(JSON.stringify(findMany.mock.calls[0][0].where.normalizedOrderName).toUpperCase()).toContain('ALIAS');
  findMany.mockResolvedValueOnce([{customer},{customer:{...customer,id:'other'}}]);
  expect(await lookup(['sales-b'])).toEqual(sample.ambiguous);
});
