import {bindBuyer,buyerChoices,pickBuyer} from './relocation/collection';
import {
  Prisma,
  ReceiptGeneratorSessionStatus,
  ReceiptStatus,
  UploadedAssetAttachmentType,
  UploadedAssetCategory,
  UploadedAssetStatus,
  UserRole,
} from '@prisma/client';
import { rm } from 'fs/promises';
import { createHash, randomUUID } from 'crypto';
import { db } from '@/lib/db';
import { promoteUnassociatedDepositOrder } from '@/lib/deposit-order-routing';
import { customerOrderName } from '@/lib/customer-business-label';
import { createApiError } from '@/lib/api-error';
import { mapSessionForClient } from "./receipt-generator-ticket";
import { recordAuditEventInTransaction } from '@/lib/audit';
import { auditActions, auditTargetTypes } from '@/lib/audit-catalog';
import { allocateNextReceiptNo } from '@/lib/receipt-number';
import {
  buildReceiptGeneratorLayout,
  normalizeReceiptGeneratorFraisStatus,
  normalizeReceiptGeneratorPaymentMode,
  normalizeReceiptGeneratorPaymentType,
  normalizeReceiptGeneratorReceivedBy,
} from '@/lib/receipt-generator-layout';
import { saveReceiptGeneratorArtifact } from '@/lib/receipt-generator-image';
import { canAccessOwnedResourceAsync } from '@/lib/ownership';
import { signingQuotes } from './settlement/quote';
import { lockReceiptBalances } from '@/lib/order-balance-lock';
import { runFinancialTransaction as runInTransaction } from '@/lib/transaction';
import { projectPaymentReceiptInTransaction } from '@/lib/email/email-notification-projector';
import { lookupInvoiceOrderContext } from '@/lib/invoice-read-service';
import { ensureDepositPoolInvoice, updateOrderBalance } from '@/lib/matching';
import { syncOrderAliases } from '@/lib/order-alias-db';
import { resolveUploadedAssetAbsolutePath } from '@/lib/uploaded-asset-service';
import {
  getReceiptGeneratorCustomerCompanyName,
  getReceiptGeneratorCustomerName,
} from '@/lib/receipt-generator-customer';
import type { CurrentUser } from '@/lib/request-auth';
import { settleSignedTransfer } from '@/lib/signed-balance-transfer';
import { lockSwiftDetail } from '@/lib/swift-transfer-service';

function badRequest(message: string, detail?: unknown) {
  return createApiError({ code: 'BAD_REQUEST', status: 400, message, detail });
}

function forbidden(message: string, detail?: unknown) {
  return createApiError({ code: 'FORBIDDEN', status: 403, message, detail });
}

function isReceiptNoUniqueError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; meta?: { target?: unknown } };
  if (candidate.code !== 'P2002') return false;
  const target = candidate.meta?.target;
  return Array.isArray(target)
    ? target.includes('receiptNo')
    : String(target || '').includes('receiptNo');
}

function receiptNoConflict(receiptNo: string | null | undefined) {
  const normalizedReceiptNo = receiptNo?.trim() || null;
  return createApiError({
    code: 'CONFLICT',
    status: 409,
    message: normalizedReceiptNo
      ? `收据号 ${normalizedReceiptNo} 已存在，请换一个编号`
      : '收据号已存在，请换一个编号',
    detail: { receiptNo: normalizedReceiptNo },
  });
}

function requireGeneratorRole(currentUser: CurrentUser) {
  if (currentUser.role === UserRole.USER) {
    throw forbidden('当前角色无权生成签名收据', { role: currentUser.role });
  }
}

function sanitizePositiveAmount(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw badRequest('收款金额无效', { value });
  }
  return Number(amount.toFixed(2));
}

function trimString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function createDepositOrderForGenerator(tx: Prisma.TransactionClient, params: {
  orderNo: string;
  usd: number;
  customerId: string;
  customerMark: string;
  customerName: string;
  customerPhone: string | null;
  customerCity: string | null;
  currentUserId: string;
}) {
  const invoiceId = await ensureDepositPoolInvoice(params.currentUserId, tx);
  const created = await tx.order.create({
    data: {
      invoiceId,
      orderNo: params.orderNo,
      amount: 0,
      orderBalance: -params.usd,
      createdBy: params.currentUserId,
      customerId: params.customerId,
      customerMark: params.customerMark,
      customerName: params.customerName,
      customerPhone: params.customerPhone,
      customerCity: params.customerCity,
      needsCustomerFix: false,
    },
  });
  await syncOrderAliases(tx, created.id, params.orderNo);
  return created.id;
}

function fileToBuffer(file: File) {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().then((data) => Buffer.from(data));
  }
  return new Response(file).arrayBuffer().then((data) => Buffer.from(data));
}

async function buildCreationContext(currentUser: CurrentUser, rawOrderNo: string, usdAmount: number, options: {
  allowDepositPoolOrder?: boolean; buyerId?:string;
} = {}) {
  const context = await lookupInvoiceOrderContext(currentUser, rawOrderNo);
  const exactMatches = Array.isArray(context.data?.exactMatches) ? context.data.exactMatches : [];
  const latestMatch = exactMatches[0] || null;
  const resolvedCustomerOrder = exactMatches.find((row) => row.customerId && !row.needsCustomerFix) || null;
  const inferredCustomer = context.data?.inferredCustomer || null;
  const choice=pickBuyer(context.data?.buyers||[],options.buyerId);
  if((options.buyerId&&!choice)||(choice&&exactMatches.length!==1))throw badRequest('请核对订单号与付款客户 / Verify the order number and buyer');
  const customer = choice || (resolvedCustomerOrder
    ? {
        id: resolvedCustomerOrder.customerId,
        mark: resolvedCustomerOrder.customerMark,
        companyName: getReceiptGeneratorCustomerCompanyName(resolvedCustomerOrder.customer),
        name: getReceiptGeneratorCustomerName(resolvedCustomerOrder.customer, resolvedCustomerOrder.customer ? null : resolvedCustomerOrder.customerName),
        orderName: customerOrderName(resolvedCustomerOrder.customer || { mark: resolvedCustomerOrder.customerMark }, resolvedCustomerOrder.customerName),
        phone: resolvedCustomerOrder.customerPhone,
        city: resolvedCustomerOrder.customerCity,
      }
    : inferredCustomer
      ? {
          id: inferredCustomer.id,
          mark: inferredCustomer.mark,
          companyName: getReceiptGeneratorCustomerCompanyName(inferredCustomer),
          name: inferredCustomer.name,
          orderName: customerOrderName(inferredCustomer),
          phone: inferredCustomer.phone,
          city: inferredCustomer.city,
        }
      : null);

  if (!latestMatch && !options.allowDepositPoolOrder) {
    throw badRequest('未找到对应订单，无法生成签名收据', { orderNo: rawOrderNo });
  }
  if (!customer?.id || !customer?.mark || (!customer?.name && !customer?.companyName)) {
    throw badRequest('订单未能唯一匹配客户，请先修复客户信息', {
      orderNo: rawOrderNo,
      derivedOrderName: context.data?.derivedOrderName || null,
    });
  }

  const balanceBefore = choice?Number(choice.balance):latestMatch ? Number(latestMatch.orderBalance || 0) : null;
  const matchedOrderNo = latestMatch?.orderNo || rawOrderNo;
  const matchedInvNo = latestMatch?.invoice?.invNo || null;
  const layout = buildReceiptGeneratorLayout({
      receiptNo: 'PENDING',
      orderNo: matchedOrderNo,
      invNo: matchedInvNo,
      customerMark: customer.mark,
      customerCompanyName: customer.companyName || null,
      customerName: customer.name,
      clientTel: customer.phone || null,
      usdAmount,
      balanceBefore,
      paymentMode: 'Espèces',
  });

  return {
    relocated:!!choice,
    orderId: latestMatch?.id || null,
    orderNo: matchedOrderNo,
    invNo: matchedInvNo,
    customerId: customer.id,
    customerMark: customer.mark,
    customerCompanyName: customer.companyName || null,
    customerName: customer.name,
    customerOrderName: customer.orderName,
    customerPhone: customer.phone || null,
    customerCity: customer.city || null,
    balanceBefore,
    layout,
  };
}

export async function createReceiptGeneratorSession(currentUser: CurrentUser, input: {
  operationId: string;
  buyerId?:string;
  orderNo: string;
  usdAmount: number;
  paymentMode?: string | null;
  fraisStatus?: string | null;
  paymentType?: string | null;
  receivedBy?: string | null;
}) {
  requireGeneratorRole(currentUser);
  const orderNo = trimString(input.orderNo);
  if (!orderNo) {
    throw badRequest('ORDER NO 不能为空');
  }
  const usdAmount = sanitizePositiveAmount(input.usdAmount);
  const paymentMode = normalizeReceiptGeneratorPaymentMode(input.paymentMode);
  const fraisStatus = normalizeReceiptGeneratorFraisStatus(input.fraisStatus);
  const paymentType = normalizeReceiptGeneratorPaymentType(input.paymentType);
  const receivedBy = normalizeReceiptGeneratorReceivedBy(input.receivedBy);
  const isDeposit = paymentType === 'Deposit';
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.operationId || '')) throw badRequest('Missing opening ID; reload and retry.');
  const receiptKey = createHash('sha256').update(JSON.stringify([currentUser.id, input.operationId])).digest('hex');
  const requestHash = createHash('sha256').update(JSON.stringify([orderNo, usdAmount, paymentMode, fraisStatus, paymentType, receivedBy,...(input.buyerId?[input.buyerId]:[])])).digest('hex');
  // The creation audit outlives archival/deletion. A retry must never resurrect an old opening.
  async function replay(client: Pick<Prisma.TransactionClient, 'auditLog' | 'receiptGeneratorSession' | 'user'>) {
    const entry = await client.auditLog.findFirst({ where: { targetType: auditTargetTypes.RECEIPT, targetId: receiptKey, actorId: currentUser.id, action: auditActions.RECEIPT_CREATE }, select: { metadata: true } });
    if (!entry) return null;
    if ((entry.metadata as { requestHash?: string } | null)?.requestHash !== requestHash) throw conflict('OPENING_CHANGED', 'Opening ID already used for different contents.');
    const session = await client.receiptGeneratorSession.findUnique({ where: { receiptId: receiptKey }, include: { receipt: true } });
    if (!session?.receipt) throw conflict('ORIGINAL_UNAVAILABLE', 'Original receipt unavailable. Check signing recovery.');
    if (session.createdBy !== currentUser.id || !await canAccessOwnedResourceAsync(session.receipt.managedById || session.receipt.createdBy, currentUser, client)) throw forbidden('无权访问该签名收据会话');
    return { session, receipt: session.receipt, layout: mapSessionForClient(session).layout };
  }
  const previous = await replay(db);
  const format = (result: { session: {id: string; status: string}; receipt: {id: string; receiptNo: string | null; status: string}; layout: ReturnType<typeof buildReceiptGeneratorLayout> }) => ({
    data: { sessionId: result.session.id, receiptId: result.receipt.id, receiptNo: result.receipt.receiptNo,
      status: result.receipt.status, sessionStatus: result.session.status, layout: result.layout, signingPath: '/receipt-generator/' + result.session.id },
    message: '签名收据会话已创建',
  });
  if (previous) return format(previous);
  const creationContext = await buildCreationContext(currentUser, orderNo, usdAmount, {
    allowDepositPoolOrder: isDeposit,buyerId:input.buyerId,
  });
  const effectiveOrderNo = creationContext.orderNo;

  let result;
  try {
    result = await runInTransaction(async (tx) => {
      const existing = await replay(tx);
      if (existing) return existing;
      const receiptNo = await allocateNextReceiptNo(tx);
      const orderId = creationContext.orderId || (isDeposit
        ? await createDepositOrderForGenerator(tx, {
            orderNo: effectiveOrderNo,
            usd: usdAmount,
            customerId: creationContext.customerId,
            customerMark: creationContext.customerMark,
            customerName: creationContext.customerOrderName,
            customerPhone: creationContext.customerPhone,
            customerCity: creationContext.customerCity,
            currentUserId: currentUser.id,
          })
        : null);
      if (isDeposit && creationContext.orderId) {
        await promoteUnassociatedDepositOrder(tx, creationContext.orderId, currentUser.id);
      }
      const buyer=await bindBuyer(tx,currentUser,orderId,creationContext.customerId);
      if(!!buyer!==creationContext.relocated || (buyer&&Number(buyer.balance)!==creationContext.balanceBefore))throw conflict('TICKET_CHANGED','客户余额变化，请刷新 / Buyer balance changed');
      const quote=isDeposit?undefined:(await signingQuotes(tx,orderId,[creationContext.customerId],usdAmount)).get(creationContext.customerId);
      const balanceBefore=quote?.balanceBefore ?? creationContext.balanceBefore;
      const finalizedLayout = buildReceiptGeneratorLayout({
        receiptNo,
        orderNo: effectiveOrderNo,
        invNo: creationContext.invNo,
        customerMark: creationContext.customerMark,
        customerCompanyName: creationContext.customerCompanyName,
        customerName: creationContext.customerName,
        clientTel: creationContext.customerPhone,
        usdAmount,
        balanceBefore,roundingAdjustment:quote?.roundingAdjustment,projectedBalanceAfter:quote?.balanceAfter,
        paymentMode,
        fraisStatus,
        paymentType: quote?.suggestedPaymentType ?? paymentType,
        receivedBy,
      });

      const receipt = await tx.receipt.create({
        data: {
          id: receiptKey,
          receiptNo,
          date: new Date(),
          tel: creationContext.customerPhone,
          usd: usdAmount,
          invNo: creationContext.invNo,
          orderNo: effectiveOrderNo,
          payer: finalizedLayout.clientName,
          status: ReceiptStatus.SIGNING_PENDING,
          isDeposit,
          customerId: creationContext.customerId,
          customerMark: creationContext.customerMark,
          customerName: creationContext.customerName,
          customerPhone: creationContext.customerPhone,
          customerCity: creationContext.customerCity,
          needsCustomerFix: false,
          orderId,
          createdBy: currentUser.id,
          note: '签名收据待完成',
        },
        select: {
          id: true,
          receiptNo: true,
          status: true,
        },
      });

      const session = await tx.receiptGeneratorSession.create({
        data: {
          receiptId: receipt.id,
          receiptNo,
          orderNo: effectiveOrderNo,
          invNo: creationContext.invNo,
          customerId: creationContext.customerId,
          customerMark: creationContext.customerMark,
          customerName: creationContext.customerName,
          clientTel: creationContext.customerPhone,
          usd: usdAmount,
          balanceBefore,
          balanceAfter: finalizedLayout.balanceAfter,
          amountInWords: finalizedLayout.amountInWords,
          motif: finalizedLayout.motif,
          layoutSnapshot: buyer ? {...finalizedLayout,relocatedBuyerId:buyer.customerId} : finalizedLayout,
          status: ReceiptGeneratorSessionStatus.PENDING,
          createdBy: currentUser.id,
        },
        select: {
          id: true,
          receiptId: true,
          receiptNo: true,
          status: true,
        },
      });

      await recordAuditEventInTransaction(tx, { action: auditActions.RECEIPT_CREATE, actorId: currentUser.id, targetType: auditTargetTypes.RECEIPT,
        targetId: receipt.id, metadata: { mode: 'generator-session', requestHash, receiptNo, sessionId: session.id } });
      return { receipt, session, layout: finalizedLayout };
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const winner = await replay(db);
      if (winner) return format(winner);
    }
    if (isReceiptNoUniqueError(error)) {
      throw receiptNoConflict(null);
    }
    throw error;
  }

  return format(result);
}

export async function changeSigningBuyer(user:CurrentUser,sessionId:string,buyerId:string,digest:string){
 requireGeneratorRole(user);
 return runInTransaction(async tx=>{
  const s=await tx.receiptGeneratorSession.findUnique({where:{id:sessionId},include:{receipt:true}});
  if(!s?.receipt||s.status!=='PENDING'||s.receipt.status!=='SIGNING_PENDING'||!s.receipt.orderId||
    !await canAccessOwnedResourceAsync(s.receipt.managedById||s.receipt.createdBy,user,tx))throw forbidden('无权更换付款客户');
  const r=s.receipt;
  await lockReceiptBalances(tx,[r.id]);
  const ticket=mapSessionForClient(s,user.id);
  if(ticket.ticketDigest!==digest||await tx.deletionRequest.count({where:{status:'PENDING',targetType:'RECEIPT',targetId:r.id}}))throw conflict('TICKET_CHANGED','请重新打开收据 / Reopen this receipt');
  const buyers=await buyerChoices(tx,user,r.orderId);
  const c=pickBuyer(buyers,buyerId);
  if(!c)throw badRequest('该单未转移 / Not relocated');
  const bound = await bindBuyer(tx,user,r.orderId,c.id);
  if (!bound || bound.customerMark !== c.mark || bound.customerName !== c.name ||
    bound.customerPhone !== c.phone || bound.customerCompanyName !== c.companyName) {
    throw conflict('TICKET_CHANGED', '客户资料变化，请刷新 / Buyer changed. Refresh this receipt.');
  }
  const priorRevision = (s.layoutSnapshot as {buyerRevision?: string} | null)?.buyerRevision;
  const buyerRevision = c.id === r.customerId ? priorRevision : randomUUID();
  const fields={customerId:c.id,customerName:c.name,customerMark:c.mark};
  const quote=(await signingQuotes(tx,r.orderId,[c.id],r.usd.toNumber(),r.id)).get(c.id);
  const balanceBefore=quote?.balanceBefore ?? Number(c.balance);
  const layout=mapSessionForClient({...s,...fields,balanceBefore:new Prisma.Decimal(balanceBefore),
    layoutSnapshot:{...ticket.layout,clientName:'',customerCompanyName:c.companyName,centPrecision:true,roundingAdjustment:quote?.roundingAdjustment ?? 0,
      balanceAfter:quote?.balanceAfter ?? null,
      paymentType:quote?.suggestedPaymentType ?? ticket.layout.paymentType},
    receipt:{...r,...fields,payer:null,tel:c.phone || null}},user.id).layout;
  await tx.receipt.update({where:{id:r.id,status:'SIGNING_PENDING',updatedAt:r.updatedAt},data:{...fields,tel:c.phone || null,
    customerPhone:c.phone,customerCity:c.city,payer:layout.clientName}});
  const updated=await tx.receiptGeneratorSession.update({where:{id:s.id,status:'PENDING',updatedAt:s.updatedAt},
    data:{...fields,clientTel:c.phone || null,balanceBefore,balanceAfter:layout.balanceAfter,layoutSnapshot:{...layout,relocatedBuyerId:c.id,...(buyerRevision ? {buyerRevision} : {})}},include:{receipt:true}});
  await recordAuditEventInTransaction(tx,{action:auditActions.RECEIPT_UPDATE,targetType:auditTargetTypes.RECEIPT,targetId:r.id,
    actorId:user.id,metadata:{mode:'change-signing-buyer',before:r.customerId,after:c.id}});
  return {data:{...mapSessionForClient(updated,user.id),buyers,buyerId:c.id,receiptStatus:r.status,canFinalize:true}};
 });
}

function conflict(reason: string, message: string) {
  return createApiError({ code: 'CONFLICT', status: 409, message, detail: { reason } });
}

export async function finalizeReceiptGeneratorSession(currentUser: CurrentUser, input: {
  sessionId: string;
  receiptImage: File;
  receiverSignature: File;
  payerSignature: File;
  receiptId: string;
  receiverDigest: string;
  payerDigest: string;
}) {
  requireGeneratorRole(currentUser);
  const sessionId = trimString(input.sessionId);
  if (!sessionId) {
    throw badRequest('缺少签名会话ID');
  }
  if (!input.receiptImage || !input.receiverSignature || !input.payerSignature) {
    throw badRequest('签名或收据图片缺失');
  }

  async function inspect(client: Pick<Prisma.TransactionClient, 'receiptGeneratorSession' | 'user'>) {
    const session = await client.receiptGeneratorSession.findUnique({ where: { id: sessionId }, include: {
      receipt: { include: { generatedByBalanceTransfer: { select: {
        sourceReceiptId: true, sourceDetailId: true, fromOrderId: true, toOrderId: true, state: true,
      } } } },
    } });
    if (!session?.receipt) throw conflict('ORIGINAL_UNAVAILABLE', 'Check the signing recovery area and restore the original receipt before retrying.');
    if (!(await canAccessOwnedResourceAsync(session.receipt.managedById || session.receipt.createdBy, currentUser, client))) throw forbidden('无权完成该签名收据');
    const ticket = mapSessionForClient(session,currentUser.id);
    const finalized = session.status === 'FINALIZED';
    if (finalized && (session.layoutSnapshot as {signedBy?:string} | null)?.signedBy !== currentUser.id) throw forbidden('无权重试其他操作员的签名提交');
    const digest = finalized ? (session.layoutSnapshot as { signedDigest?: string } | null)?.signedDigest : ticket.ticketDigest;
    if (!digest || session.receipt.id !== input.receiptId || digest !== input.receiverDigest || digest !== input.payerDigest) {
      throw conflict('TICKET_CHANGED', 'Receipt changed. Both parties must sign the updated receipt.');
    }
    if (!finalized && (session.status !== 'PENDING' || session.receipt.status !== 'SIGNING_PENDING')) throw conflict('ORIGINAL_UNAVAILABLE', 'Restore the original signing receipt before retrying.');
    return { session, receipt: session.receipt, ticket, finalized };
  }
  const response = (item: { finalImageUrl: string | null; finalImageName: string | null; receipt: {id: string; status: string; receiptNo: string | null} | null }) => ({
    data: { sessionId, receiptId: item.receipt!.id, receiptNo: item.receipt!.receiptNo, receiptStatus: item.receipt!.status,
      imageUrl: item.finalImageUrl, imageName: item.finalImageName }, message: '签名收据已生成',
  });
  const initial = await inspect(db);
  if (initial.finalized) return response(initial.session);
  const { receipt, session } = initial;

  const [receiptBuffer, receiverSignatureBuffer, payerSignatureBuffer] = await Promise.all([
    fileToBuffer(input.receiptImage),
    fileToBuffer(input.receiverSignature),
    fileToBuffer(input.payerSignature),
  ]);

  const savedArtifacts: Array<{ path: string }> = [];
  const attemptId = randomUUID();
  let reused = false;
  let transactionStarted = false;
  let updated;

  try {
    const receiptImage = await saveReceiptGeneratorArtifact({
      kind: 'receipt',
      attemptId,
      receiptNo: session.receiptNo,
      buffer: receiptBuffer,
      mime: input.receiptImage.type || 'image/png',
    });
    savedArtifacts.push(receiptImage);

    const receiverSignature = await saveReceiptGeneratorArtifact({
      kind: 'receiver-signature',
      attemptId,
      receiptNo: session.receiptNo,
      buffer: receiverSignatureBuffer,
      mime: input.receiverSignature.type || 'image/png',
    });
    savedArtifacts.push(receiverSignature);

    const payerSignature = await saveReceiptGeneratorArtifact({
      kind: 'payer-signature',
      attemptId,
      receiptNo: session.receiptNo,
      buffer: payerSignatureBuffer,
      mime: input.payerSignature.type || 'image/png',
    });
    savedArtifacts.push(payerSignature);

    transactionStarted = true;
    updated = await runInTransaction(async (tx) => {
      const transfer = receipt.generatedByBalanceTransfer;
      if (transfer?.sourceDetailId) await lockSwiftDetail(tx, transfer.sourceDetailId);
      if (transfer?.sourceReceiptId) {
        await lockReceiptBalances(tx, [receipt.id, transfer.sourceReceiptId], [transfer.fromOrderId, transfer.toOrderId]);
      } else {
        await lockReceiptBalances(tx, [receipt.id]);
      }
      await tx.$queryRaw(Prisma.sql`SELECT id FROM ReceiptGeneratorSession WHERE id = ${sessionId} FOR UPDATE`);
      const current = await inspect(tx);
      if (current.finalized) { reused = true; return current.session; }
      const buyer=await bindBuyer(tx,currentUser,current.receipt.orderId,current.receipt.customerId);
      const snapshot=current.session.layoutSnapshot as {relocatedBuyerId?:string;customerCompanyName?:string;roundingAdjustment?:number;balanceAfter?:number;paymentType?:string}|null;
      const payer=current.receipt.customerId;
      // A forecast of zero is a reviewed value too. Old signed layouts omit this field.
      const projected=typeof snapshot?.roundingAdjustment==='number';
      const quote=payer && (buyer || projected) ?
        (await signingQuotes(tx,current.receipt.orderId,[payer],current.receipt.usd.toNumber(),current.receipt.id)).get(payer) : undefined;
      if(projected && (!quote || quote.roundingAdjustment!==snapshot.roundingAdjustment ||
          quote.balanceAfter!==snapshot.balanceAfter || !current.session.balanceAfter?.eq(quote.balanceAfter) ||
          quote.suggestedPaymentType!==snapshot.paymentType ||
          !current.session.balanceBefore?.eq(quote.balanceBefore)))
        throw conflict('TICKET_CHANGED','尾差已变化，请核对余额后重新生成 / Rounding changed. Recreate this receipt.');
      if((snapshot?.relocatedBuyerId&&!buyer)||buyer&&(!current.session.balanceBefore?.eq(quote?.balanceBefore ?? buyer.balance)||buyer.customerMark!==current.receipt.customerMark||buyer.customerName!==current.receipt.customerName||
        (buyer.customerPhone||null)!==(current.receipt.tel||null)||(buyer.customerCompanyName||null)!==(snapshot?.customerCompanyName||null)))
        throw conflict('TICKET_CHANGED','付款客户或余额变化，请重新选择并双签 / Buyer or balance changed. Reselect and sign again.');
      const claim = await tx.receiptGeneratorSession.updateMany({ where: {
        id: sessionId, status: 'PENDING', updatedAt: current.session.updatedAt,
        receipt: { is: { id: receipt.id, status: 'SIGNING_PENDING', updatedAt: current.receipt.updatedAt } },
      }, data: { status: 'FINALIZED' } });
      if (claim.count !== 1) throw createApiError({ code: 'CONFLICT', status: 409, message: '签名会话已结束或进入恢复区，请刷新后查看' });
      const settlement = transfer?.sourceReceiptId ? await settleSignedTransfer(tx, currentUser, receipt.id) : null;
      const sessionUpdateData: Prisma.ReceiptGeneratorSessionUpdateInput = {
        status: ReceiptGeneratorSessionStatus.FINALIZED,
        receiverSignatureUrl: receiverSignature.path,
        receiverSignatureName: receiverSignature.name,
        payerSignatureUrl: payerSignature.path,
        payerSignatureName: payerSignature.name,
        finalImageUrl: receiptImage.path,
        finalImageName: receiptImage.name,
        layoutSnapshot: { ...current.ticket.layout, signedDigest: current.ticket.ticketDigest, signedBy: currentUser.id },
      };

      await tx.receipt.update({
        where: { id: receipt.id },
        data: {
          status: settlement?.status ?? ReceiptStatus.SR_Received,
          imageUrl: receiptImage.path,
          imageName: receiptImage.name,
          note: '签名收据已生成',
        },
      });

      if (current.receipt.orderId) {
        await updateOrderBalance(current.receipt.orderId, tx);
      }
      if (settlement) await updateOrderBalance(settlement.fromOrderId, tx);
      else await projectPaymentReceiptInTransaction(tx, { receiptId: receipt.id, actorId: currentUser.id });

      await tx.uploadedAsset.createMany({
        data: [
          {
            path: receiverSignature.path,
            name: receiverSignature.name,
            category: UploadedAssetCategory.RECEIPT_GENERATOR_SIGNATURE,
            mimeType: input.receiverSignature.type || 'image/png',
            sizeBytes: receiverSignatureBuffer.byteLength,
            createdBy: session.createdBy,
            status: UploadedAssetStatus.ATTACHED,
            attachedType: UploadedAssetAttachmentType.RECEIPT_GENERATOR_SESSION,
            attachedId: session.id,
          },
          {
            path: payerSignature.path,
            name: payerSignature.name,
            category: UploadedAssetCategory.RECEIPT_GENERATOR_SIGNATURE,
            mimeType: input.payerSignature.type || 'image/png',
            sizeBytes: payerSignatureBuffer.byteLength,
            createdBy: session.createdBy,
            status: UploadedAssetStatus.ATTACHED,
            attachedType: UploadedAssetAttachmentType.RECEIPT_GENERATOR_SESSION,
            attachedId: session.id,
          },
          {
            path: receiptImage.path,
            name: receiptImage.name,
            category: UploadedAssetCategory.RECEIPT_GENERATOR_FINAL,
            mimeType: input.receiptImage.type || 'image/png',
            sizeBytes: receiptBuffer.byteLength,
            createdBy: session.createdBy,
            status: UploadedAssetStatus.ATTACHED,
            attachedType: UploadedAssetAttachmentType.RECEIPT,
            attachedId: receipt.id,
          },
        ],
      });

      await recordAuditEventInTransaction(tx, { action: auditActions.RECEIPT_UPDATE, actorId: currentUser.id, targetType: auditTargetTypes.RECEIPT,
        targetId: receipt.id, metadata: { mode: 'generator-finalize', sessionId, receiptNo: current.ticket.receiptNo, digest: current.ticket.ticketDigest } });
      return tx.receiptGeneratorSession.update({
        where: { id: sessionId },
        data: sessionUpdateData,
        include: {
          receipt: {
            select: {
              id: true,
              receiptNo: true,
              status: true,
              imageUrl: true,
              imageName: true,
            },
          },
        },
      });
    });
  } catch (error) {
    // An acknowledgement can be lost even after COMMIT. Never unlink a committed receipt.
    if (transactionStarted) {
      const stored = await db.receiptGeneratorSession.findUnique({ where: {id:sessionId}, select: {finalImageUrl:true} });
      if (stored?.finalImageUrl && savedArtifacts.some(file => file.path === stored.finalImageUrl)) {
        const recorded = await inspect(db);
        if (recorded.finalized) return response(recorded.session);
      }
    }
    await Promise.all(
      savedArtifacts.map((artifact) =>
        rm(resolveUploadedAssetAbsolutePath(artifact.path), { force: true }).catch(() => undefined),
      ),
    );
    throw error;
  }

  if (reused) await Promise.all(savedArtifacts.map(file => rm(resolveUploadedAssetAbsolutePath(file.path), { force: true })));
  return response(updated);
}
