import { fireEvent, render, screen, within } from '@testing-library/react';
import { ReceiptGeneratorLaunchDialog } from './receipt-generator-launch-dialog';

describe('ReceiptGeneratorLaunchDialog', () => {
  const tx = (zh: string) => zh;

  const defaultProps = {
    open: true,
    orderNo: 'Big Alpha-07',
    usdAmount: '2500',
    receiptNo: '0010000',
    paymentMode: 'Espèces' as const,
    fraisStatus: 'Payé' as const,
    paymentType: 'Standard' as const,
    receivedBy: 'Mamadou Dian Diallo' as const,
    loadingContext: false,
    creatingSession: false,
    error: null,
    context: null,
    tx,
    onOpenChange: jest.fn(),
    onOrderNoChange: jest.fn(),
    onUsdAmountChange: jest.fn(),
    onPaymentModeChange: jest.fn(),
    onFraisStatusChange: jest.fn(),
    onPaymentTypeChange: jest.fn(),
    onReceivedByChange: jest.fn(),
    onSubmit: jest.fn(),
  };

  it('shows only the verified classification or an explicit deposit when a quote is available', () => {
    render(<ReceiptGeneratorLaunchDialog {...defaultProps} context={{
      invNo: 'SYNTHETIC', customer: null, balanceBefore: 2500.5, suggestedPaymentType:'Final',
      preview:{ balanceAfter:0, roundingAdjustment:0.5 },
    }}/>);
    const type = screen.getByLabelText('付款类型');
    expect(type).toHaveValue('Final');
    expect(within(type).getByRole('option', {name:'Standard'})).toBeDisabled();
    expect(within(type).getByRole('option', {name:'Deposit'})).toBeEnabled();
  });

  it('shows the customer label as COMPANY_NAME plus MARK when matched context includes company name', () => {
    render(
      <ReceiptGeneratorLaunchDialog
        {...defaultProps}
        context={{
          invNo: 'L25MH060523',
          customer: {
            id: 'cust-1',
            mark: 'Big Alpha',
            name: 'Alpha Oumar Diallo',
            companyName: 'Alpha Trading SARL',
            phone: '628 38 63 63',
            city: 'Conakry',
          },
          balanceBefore: 34660,
          preview: {
            balanceAfter: 32160,
          },
        } as any}
      />
    );

    expect(screen.getByText('Alpha Trading SARL "Big Alpha"')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Oumar Diallo "Big Alpha"')).not.toBeInTheDocument();
  });

  it('falls back to customer NAME plus MARK when company name is blank', () => {
    render(
      <ReceiptGeneratorLaunchDialog
        {...defaultProps}
        context={{
          invNo: 'L25MH060523',
          customer: {
            id: 'cust-1',
            mark: 'Big Alpha',
            name: 'Alpha Oumar Diallo',
            companyName: '',
            phone: '628 38 63 63',
            city: 'Conakry',
          },
          balanceBefore: 34660,
          preview: null,
        } as any}
      />
    );

    expect(screen.getByText('Alpha Oumar Diallo "Big Alpha"')).toBeInTheDocument();
  });

  it('shows the server-assigned receipt number preview as read-only before signing', () => {
    render(<ReceiptGeneratorLaunchDialog {...defaultProps} />);

    const input = screen.getByLabelText('收据号');
    expect(input).toHaveValue('0010000');
    expect(input).toHaveAttribute('readonly');
    expect(screen.getByText('提交时由服务器原子分配，显示值仅作预览。')).toBeInTheDocument();
  });

  it('does not display a fake number or disable signing when the suggestion is missing', () => {
    const onSubmit = jest.fn();
    render(<ReceiptGeneratorLaunchDialog {...defaultProps} receiptNo="" onSubmit={onSubmit} />);
    expect(screen.getByLabelText('收据号')).toHaveValue('');
    expect(screen.getByLabelText('收据号')).toHaveAttribute('placeholder', '提交时自动分配');
    fireEvent.click(screen.getByRole('button', { name: '进入签名' }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('shows payment, frais, payment type, and receiver selectors with the required defaults and options', () => {
    const onPaymentModeChange = jest.fn();
    const onFraisStatusChange = jest.fn();
    const onPaymentTypeChange = jest.fn();
    const onReceivedByChange = jest.fn();

    render(
      <ReceiptGeneratorLaunchDialog
        {...defaultProps}
        onPaymentModeChange={onPaymentModeChange}
        onFraisStatusChange={onFraisStatusChange}
        onPaymentTypeChange={onPaymentTypeChange}
        onReceivedByChange={onReceivedByChange}
      />
    );

    const paymentMode = screen.getByLabelText('支付方式');
    expect(paymentMode).toHaveValue('Espèces');
    expect(screen.getByRole('option', { name: 'Espèces' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Virement' })).toBeInTheDocument();
    fireEvent.change(paymentMode, { target: { value: 'Virement' } });
    expect(onPaymentModeChange).toHaveBeenCalledWith('Virement');

    const frais = screen.getByLabelText('Frais');
    expect(frais).toHaveValue('Payé');
    expect(screen.getByRole('option', { name: 'Payé' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Non payé' })).toBeInTheDocument();
    fireEvent.change(frais, { target: { value: 'Non payé' } });
    expect(onFraisStatusChange).toHaveBeenCalledWith('Non payé');

    const paymentType = screen.getByLabelText('付款类型');
    expect(paymentType).toHaveValue('Standard');
    expect(screen.getByRole('option', { name: 'Deposit' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Full' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Initial' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Standard' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Final' })).toBeInTheDocument();

    fireEvent.change(paymentType, { target: { value: 'Deposit' } });
    expect(onPaymentTypeChange).toHaveBeenCalledWith('Deposit');

    const receivedBy = screen.getByLabelText('Reçu par');
    expect(receivedBy).toHaveValue('Mamadou Dian Diallo');
    fireEvent.change(receivedBy, { target: { value: 'Transferred via bank account' } });
    expect(onReceivedByChange).toHaveBeenCalledWith('Transferred via bank account');
  });

  it('keeps the form body scrollable and footer visible in constrained viewports', () => {
    render(<ReceiptGeneratorLaunchDialog {...defaultProps} />);

    expect(screen.getByRole('dialog')).toHaveClass('overflow-hidden', 'p-0');
    expect(screen.getByTestId('receipt-generator-scroll-body')).toHaveClass('overflow-y-auto', 'flex-1');
    expect(screen.getByTestId('receipt-generator-footer')).toHaveClass('shrink-0', 'border-t');
  });

  it.each(['zh', 'en'])('supports the cash receiver in %s without changing payment mode', (locale) => {
    const onReceivedByChange = jest.fn();
    const onPaymentModeChange = jest.fn();
    render(<ReceiptGeneratorLaunchDialog {...defaultProps}
      tx={(zh, en) => locale === 'zh' ? zh : en}
      onReceivedByChange={onReceivedByChange}
      onPaymentModeChange={onPaymentModeChange}
    />);
    const receiver = screen.getByLabelText('Reçu par');
    expect(within(receiver).getByRole('option', {
      name: locale === 'zh' ? '现金（Espèces）' : 'Cash (Espèces)',
    })).toHaveValue('Espèces');
    fireEvent.change(receiver, { target: { value: 'Espèces' } });
    expect(onReceivedByChange).toHaveBeenCalledWith('Espèces');
    expect(onPaymentModeChange).not.toHaveBeenCalled();
  });
});
