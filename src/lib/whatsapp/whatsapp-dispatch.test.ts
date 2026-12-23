/** @jest-environment node */
jest.mock('./whatsapp-refresh', () => ({ refreshWhatsAppInTransaction: jest.fn() }));
jest.mock('./whatsapp-template-service', () => ({ listWhatsAppTemplateVersions: jest.fn(async () => []) }));
jest.mock('./ycloud-template-status', () => ({ isYCloudTemplateApproved: jest.fn(async () => true) }));
jest.mock('./whatsapp-settings', () => ({ getWhatsAppSettings: jest.fn(async () => ({outboundEnabled:true,testMode:true,testDestination:'+8613619767412'})) }));

jest.mock('@/lib/db', () => ({ db: { mucontInvoiceSource: { findMany: jest.fn(async () => []) }, whatsAppDelivery: { updateMany: jest.fn(), findUnique: jest.fn() } } }));
jest.mock('@/lib/transaction', () => ({ runInTransaction: jest.fn() }));
jest.mock('./whatsapp-queue', () => ({ claimWhatsAppInTransaction: jest.fn() }));
jest.mock('./ycloud-provider', () => ({
  ...jest.requireActual('./ycloud-provider'), sendYCloudTemplate: jest.fn(),
}));
import { db } from '@/lib/db';
import { runInTransaction } from '@/lib/transaction';
import { claimWhatsAppInTransaction } from './whatsapp-queue';
import { sendYCloudTemplate, WhatsAppProviderError } from './ycloud-provider';
import { dispatchWhatsAppDelivery } from './whatsapp-dispatch';
const original = { ...process.env };
import { refreshWhatsAppInTransaction } from './whatsapp-refresh';
const row = { nextSendAt: new Date(0), status: 'QUEUED', sourceId: 'source', businessSnapshot: { amount: 100, orderNos: ['ORDER-1'] }, id: 'delivery', claimToken: 'claim', senderPhone: '+123456789', parameters: ['100'], actualTo: '+224620123456', templateName: 'payment', languageCode: 'en' };
beforeEach(() => {
  jest.clearAllMocks();
  (refreshWhatsAppInTransaction as jest.Mock).mockResolvedValue(row);
  Object.assign(process.env, { YCLOUD_API_KEY: 'mock-key', YCLOUD_SENDER_PHONE: row.senderPhone, WHATSAPP_OUTBOUND_ENABLED: 'true' });
  (runInTransaction as jest.Mock).mockImplementation(async fn => fn({ receipt: { findUnique: jest.fn().mockResolvedValue({customerId:'customer',status:'SR_Received',receiptNo:'R-1',usd:100,orderNo:'ORDER-1'}) }, emailNotification: { findUnique: jest.fn().mockResolvedValue({status:'PENDING',receiptId:'receipt',customerId:'customer',currentSnapshot:row.businessSnapshot}) }, whatsAppDelivery: { findUnique: jest.fn().mockResolvedValue(row) } }));
  (db.whatsAppDelivery.findUnique as jest.Mock).mockResolvedValue(row);
  (claimWhatsAppInTransaction as jest.Mock).mockResolvedValue(row);
  (sendYCloudTemplate as jest.Mock).mockResolvedValue({ providerMessageId: 'provider' });
  (db.whatsAppDelivery.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
});
afterEach(() => { process.env = { ...original }; });
it('sends the frozen snapshot once with delivery correlation', async () => {
  expect(await dispatchWhatsAppDelivery('delivery')).toMatchObject({ sent: true });
  expect(sendYCloudTemplate).toHaveBeenCalledTimes(1);
  expect(sendYCloudTemplate).toHaveBeenCalledWith(expect.objectContaining({ externalId: 'delivery', to: row.actualTo }), expect.anything());
  expect(db.whatsAppDelivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'delivery', claimToken: 'claim', status: 'SENDING' } }));
});
it('never sends when outbound is disabled or claim is lost', async () => {
  process.env.WHATSAPP_OUTBOUND_ENABLED = 'false';
  await dispatchWhatsAppDelivery('delivery');
  expect(sendYCloudTemplate).not.toHaveBeenCalled();
  process.env.WHATSAPP_OUTBOUND_ENABLED = 'true';
  (claimWhatsAppInTransaction as jest.Mock).mockResolvedValue(null);
  await dispatchWhatsAppDelivery('delivery');
  expect(sendYCloudTemplate).not.toHaveBeenCalled();
});
it('defers before claiming or sending when source dates cannot be verified', async () => {
  (db.mucontInvoiceSource.findMany as jest.Mock).mockRejectedValueOnce(new Error('source unavailable'));
  expect(await dispatchWhatsAppDelivery('delivery')).toEqual({ sent: false });
  expect(refreshWhatsAppInTransaction).not.toHaveBeenCalled();
  expect(claimWhatsAppInTransaction).not.toHaveBeenCalled();
  expect(sendYCloudTemplate).not.toHaveBeenCalled();
  expect(db.whatsAppDelivery.updateMany).not.toHaveBeenCalled();
});
it('records timeout uncertainty without a retry', async () => {
  (sendYCloudTemplate as jest.Mock).mockRejectedValue(new Error('timeout'));
  expect(await dispatchWhatsAppDelivery('delivery')).toMatchObject({ uncertain: true });
  expect(sendYCloudTemplate).toHaveBeenCalledTimes(1);
  expect(db.whatsAppDelivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'UNCERTAIN', failureCode: 'TRANSPORT_UNCERTAIN' } }));
});
it('records explicit rejection', async () => {
  (sendYCloudTemplate as jest.Mock).mockRejectedValue(new WhatsAppProviderError('REJECTED', '400', 'bad'));
  await dispatchWhatsAppDelivery('delivery');
  expect(db.whatsAppDelivery.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'FAILED', failureCode: 'PROVIDER_REJECTED', claimToken: null, claimedAt: null } }));
});
it('propagates persistence failure rather than resending or marking provider rejection', async () => {
  (db.whatsAppDelivery.updateMany as jest.Mock).mockRejectedValue(new Error('write failed'));
  await expect(dispatchWhatsAppDelivery('delivery')).rejects.toThrow('write failed');
  expect(sendYCloudTemplate).toHaveBeenCalledTimes(1);
  expect(db.whatsAppDelivery.updateMany).toHaveBeenCalledTimes(1);
});

jest.mock('./outstanding-reminders', () => ({ refreshOutstandingReminder: jest.fn(async (_tx, delivery) => delivery) }));
jest.mock('./outstanding-reminder-media', () => ({ prepareReminderMedia: jest.fn(async () => 'fresh-media') }));
import { getWhatsAppSettings } from './whatsapp-settings';
it('dispatches an explicit reminder retry while automatic projection is disabled', async () => {
  const retry = { ...row, type: 'OUTSTANDING_REMINDER', retryOf: 'parent', testMode: false };
  (getWhatsAppSettings as jest.Mock).mockResolvedValue({ outboundEnabled: true, testMode: false, reminderTestMode: false, reminderEnabled: false });
  (refreshWhatsAppInTransaction as jest.Mock).mockResolvedValue(retry);
  (claimWhatsAppInTransaction as jest.Mock).mockResolvedValue(retry);
  (db.whatsAppDelivery.findUnique as jest.Mock).mockResolvedValue({ ...retry, id: 'parent', retryOf: null,
    status: 'FAILED', failureCode: 'PROVIDER_REJECTED', providerMessageId: null, contact: { customerId: 'customer' } });
  expect(await dispatchWhatsAppDelivery(retry.id)).toMatchObject({ sent: true });
  expect(sendYCloudTemplate).toHaveBeenCalledWith(expect.objectContaining({ imageId: 'fresh-media' }), expect.anything());
  (getWhatsAppSettings as jest.Mock).mockResolvedValue({ outboundEnabled: false, reminderEnabled: false });
  (sendYCloudTemplate as jest.Mock).mockClear();
  await dispatchWhatsAppDelivery(retry.id);
  expect(sendYCloudTemplate).not.toHaveBeenCalled();
});

it('does not send a stale reminder after the upload completes', async () => {
  const delivery = { ...row, type:'OUTSTANDING_REMINDER', contact:{customerId:'customer'} };
  (getWhatsAppSettings as jest.Mock).mockResolvedValue({outboundEnabled:true, reminderEnabled:true});
  (db.whatsAppDelivery.findUnique as jest.Mock).mockResolvedValue(delivery);
  (refreshWhatsAppInTransaction as jest.Mock).mockResolvedValue(delivery);
  (claimWhatsAppInTransaction as jest.Mock).mockResolvedValue(delivery);
  const {prepareReminderMedia} = await import('./outstanding-reminder-media');
  const {refreshOutstandingReminder} = await import('./outstanding-reminders');
  (prepareReminderMedia as jest.Mock).mockImplementationOnce(async () => {
    (refreshOutstandingReminder as jest.Mock).mockResolvedValueOnce(null);
    return 'old-image';
  });
  expect(await dispatchWhatsAppDelivery(row.id)).toEqual({sent:false});
  expect(refreshOutstandingReminder).toHaveBeenCalledWith(expect.anything(),delivery,[],true);
  expect(sendYCloudTemplate).not.toHaveBeenCalled();
});
