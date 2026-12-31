import {
  classifyPaymentType,
  mapPaymentTypeClassificationToReceiptGenerator,
} from '@/lib/payment-type-classifier';

describe('payment-type-classifier', () => {
  it('bounds overpayment as well as underpayment, using the actual buyer limits', () => {
    const base = { isPoolOrder: false, isDepositPayment: false, isFirstPayment: false };
    expect(classifyPaymentType({ ...base, balanceAfter: -5.01 })).toBe('Std');
    const limits = { minimum: -10, maximum: 1 };
    expect([-10.01, -10, 0, 1, 1.01].map(balanceAfter =>
      classifyPaymentType({ ...base, balanceAfter, limits }))).toEqual(['Std', 'Final', 'Final', 'Final', 'Std']);
    expect(classifyPaymentType({ ...base, balanceAfter: 0.01, limits: { minimum: 0, maximum: 0 } })).toBe('Std');
  });

  it('classifies a first real-invoice payment that clears the balance as Full payment', () => {
    const type = classifyPaymentType({
      balanceAfter: 0,
      isPoolOrder: false,
      isDepositPayment: false,
      isFirstPayment: true,
    });

    expect(type).toBe('Full payment');
    expect(mapPaymentTypeClassificationToReceiptGenerator(type)).toBe('Full');
  });

  it('classifies a first real-invoice payment with remaining balance as Initial', () => {
    const type = classifyPaymentType({
      balanceAfter: 100,
      isPoolOrder: false,
      isDepositPayment: false,
      isFirstPayment: true,
    });

    expect(type).toBe('Initial');
    expect(mapPaymentTypeClassificationToReceiptGenerator(type)).toBe('Initial');
  });

  it('classifies an existing-payment real invoice that clears the balance as Final', () => {
    const type = classifyPaymentType({
      balanceAfter: 0,
      isPoolOrder: false,
      isDepositPayment: false,
      isFirstPayment: false,
    });

    expect(type).toBe('Final');
    expect(mapPaymentTypeClassificationToReceiptGenerator(type)).toBe('Final');
  });

  it('classifies an existing-payment real invoice with remaining balance as Standard', () => {
    const type = classifyPaymentType({
      balanceAfter: 100,
      isPoolOrder: false,
      isDepositPayment: false,
      isFirstPayment: false,
    });

    expect(type).toBe('Std');
    expect(mapPaymentTypeClassificationToReceiptGenerator(type)).toBe('Standard');
  });

  it('classifies deposit pool payments as Deposit instead of Initial', () => {
    const type = classifyPaymentType({
      balanceAfter: null,
      isPoolOrder: true,
      isDepositPayment: true,
      isFirstPayment: true,
    });

    expect(type).toBe('Deposit');
    expect(mapPaymentTypeClassificationToReceiptGenerator(type)).toBe('Deposit');
  });
});
