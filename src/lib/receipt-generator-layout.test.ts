import { amountToWordsUsd, buildReceiptGeneratorLayout } from '@/lib/receipt-generator-layout';

describe('receipt-generator-layout', () => {
  it('formats usd amounts into english words', () => {
    expect(amountToWordsUsd(2500)).toBe('Two thousand five hundred US dollars only');
    expect(amountToWordsUsd(2500.5)).toBe('Two thousand five hundred one US dollars only');
  });

  it('builds receipt layout with computed balance and motif fields', () => {
    const layout = buildReceiptGeneratorLayout({
      receiptNo: '0001000',
      orderNo: 'Big Alpha-07',
      invNo: 'L25MH060523',
      customerMark: 'Big Alpha',
      customerCompanyName: 'Alpha Trading SARL',
      customerName: 'Alpha Oumar Diallo',
      clientTel: '628 38 63 63',
      usdAmount: 2500,
      balanceBefore: 34660,
      paymentMode: 'Virement',
      fraisStatus: 'Non payé',
      paymentType: 'Standard',
      receivedBy: 'Transferred via bank account',
      generatedAt: new Date('2026-04-27T01:02:03.000Z'),
    });

    expect(layout.clientName).toBe('Alpha Trading SARL "Big Alpha"');
    expect(layout.motif).toBe('Payment for L25MH060523 Big Alpha-07');
    expect(layout.balanceAfter).toBe(32160);
    expect(layout.resteAPayer).toBe('$34,660 - $2,500 = $32,160');
    expect(layout.paymentMode).toBe('Virement');
    expect(layout.fraisStatus).toBe('Non payé');
    expect(layout.paymentType).toBe('Standard');
    expect(layout.receivedBy).toBe('Transferred via bank account');
  });

  it('shows the adjustment separately without rewriting the amount on an earlier signed layout',()=>{
    const input={receiptNo:'SIM',orderNo:'SIM-01',invNo:'SIM',customerName:'test',customerMark:null,
      clientTel:null,usdAmount:99.65,balanceBefore:100,paymentType:'Full' as const};
    expect(buildReceiptGeneratorLayout(input).balanceAfter).toBe(0.35);
    const adjusted=buildReceiptGeneratorLayout({...input,roundingAdjustment:0.35});
    expect(adjusted).toMatchObject({balanceAfter:0,usdAmount:99.65});
    expect(adjusted.resteAPayer).toContain('$0.35');
    expect(adjusted.amountInWords).toContain('sixty-five cents');
    expect(adjusted.resteAPayer).toContain('$99.65');
    const legacy=buildReceiptGeneratorLayout({...input,centPrecision:false});
    expect(legacy.amountInWords).toBe('One hundred US dollars only');
    expect(legacy).not.toHaveProperty('centPrecision');
    expect(adjusted.resteAPayer).toContain('= $0');
    expect(buildReceiptGeneratorLayout({...input,roundingAdjustment:0.34}).balanceAfter).toBe(0.35);
    const partial = {...input, balanceBefore:43, usdAmount:38, roundingAdjustment:2, projectedBalanceAfter:3};
    expect(buildReceiptGeneratorLayout(partial)).toMatchObject({roundingAdjustment:2,balanceAfter:3});
    expect(buildReceiptGeneratorLayout({...partial,projectedBalanceAfter:2.99})).toMatchObject({roundingAdjustment:0,balanceAfter:5});
    expect(buildReceiptGeneratorLayout({...partial,roundingAdjustment:2.001})).toMatchObject({roundingAdjustment:0,balanceAfter:5});
  });

  it('formats generated receipt dates in Guinea time', () => {
    const layout = buildReceiptGeneratorLayout({
      receiptNo: '0010005',
      orderNo: 'SDT-02',
      invNo: 'L25MH123456',
      customerMark: 'SDT',
      customerCompanyName: 'SDT Trading',
      customerName: 'Sadio',
      clientTel: '+224 620 00 00 00',
      usdAmount: 100,
      balanceBefore: 1000,
      generatedAt: new Date('2026-04-27T23:30:00.000Z'),
    });

    expect(layout.dateText).toBe('27/04/2026');
  });

  it('falls back to customer name when company name is blank', () => {
    const layout = buildReceiptGeneratorLayout({
      receiptNo: '0001001',
      orderNo: 'Big Alpha-08',
      invNo: 'L25MH060524',
      customerMark: 'Big Alpha',
      customerCompanyName: '   ',
      customerName: 'Alpha Oumar Diallo',
      clientTel: '628 38 63 63',
      usdAmount: 1,
      balanceBefore: 10,
      generatedAt: new Date('2026-04-27T01:02:03.000Z'),
    });

    expect(layout.clientName).toBe('Alpha Oumar Diallo "Big Alpha"');
  });

  it('defaults payment mode to Espèces and frais to Payé', () => {
    const layout = buildReceiptGeneratorLayout({
      receiptNo: '0001002',
      orderNo: 'MARY-01',
      invNo: 'L25MH060525',
      customerMark: 'MARY',
      customerCompanyName: null,
      customerName: 'Mamadou Aliou Barry',
      clientTel: '+224 620 07 11 76',
      usdAmount: 20,
      balanceBefore: 100,
    });

    expect(layout.paymentMode).toBe('Espèces');
    expect(layout.fraisStatus).toBe('Payé');
  });

  it('maps legacy payment mode values to French receipt labels', () => {
    const layout = buildReceiptGeneratorLayout({
      receiptNo: '0001002',
      orderNo: 'MARY-01',
      invNo: 'L25MH060525',
      customerMark: 'MARY',
      customerCompanyName: null,
      customerName: 'Mamadou Aliou Barry',
      clientTel: '+224 620 07 11 76',
      usdAmount: 20,
      balanceBefore: 100,
      paymentMode: 'Transfer' as never,
    });

    expect(layout.paymentMode).toBe('Virement');
  });

  it.each([
    ['Deposit', null, 'SDT-02', 'Deposit for SDT-02'],
    ['Full', 'L24MH123456', 'SDT-02', 'Full payment for L24MH123456 SDT-02'],
    ['Initial', 'L25MH123456', 'SDT-02', 'Initial payment for L25MH123456 SDT-02'],
    ['Standard', 'L25MH123456', 'SDT-02', 'Payment for L25MH123456 SDT-02'],
    ['Final', 'L25MH123456', 'SDT-02', 'Final payment for L25MH123456 SDT-02'],
  ] as const)('builds %s motif text', (paymentType, invNo, orderNo, expectedMotif) => {
    const layout = buildReceiptGeneratorLayout({
      receiptNo: '0010003',
      orderNo,
      invNo,
      customerMark: 'SDT',
      customerCompanyName: 'SDT Trading',
      customerName: 'Sadio',
      clientTel: '+224 620 00 00 00',
      usdAmount: 100,
      balanceBefore: 1000,
      paymentType,
    });

    expect(layout.motif).toBe(expectedMotif);
  });

  it('marks deposit layouts and leaves current and after balance text blank', () => {
    const layout = buildReceiptGeneratorLayout({
      receiptNo: '0010004',
      orderNo: 'SDT-02',
      invNo: 'L25MH123456',
      customerMark: 'SDT',
      customerCompanyName: 'SDT Trading',
      customerName: 'Sadio',
      clientTel: '+224 620 00 00 00',
      usdAmount: 500,
      balanceBefore: 1000,
      paymentType: 'Deposit',
    });

    expect(layout.paymentType).toBe('Deposit');
    expect(layout.balanceAfter).toBeNull();
    expect(layout.resteAPayer).toBe('');
  });
});
