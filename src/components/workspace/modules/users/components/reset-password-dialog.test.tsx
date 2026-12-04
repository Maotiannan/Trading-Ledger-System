import { act, fireEvent, render, screen } from '@testing-library/react';
import { ResetPasswordDialog } from './reset-password-dialog';

const english = (_zh: string, en: string) => en;

it('masks the new password, requires eight characters, and submits only once while pending', async () => {
  let done!: () => void;
  const reset = jest.fn(() => new Promise<void>(resolve => { done = resolve; }));
  const close = jest.fn();
  render(<ResetPasswordDialog email="operator@example.com" tx={english} onClose={close} onReset={reset} />);
  const field = screen.getByLabelText('New password');
  const button = screen.getByRole('button', { name: 'Reset password' });
  expect(field).toHaveAttribute('type', 'password');
  fireEvent.change(field, { target: { value: '1234567' } });
  expect(button).toBeDisabled();
  fireEvent.change(field, { target: { value: 'Fixture123!' } });
  const form = button.closest('form')!;
  fireEvent.submit(form);
  fireEvent.submit(form);
  expect(reset).toHaveBeenCalledTimes(1);
  expect(reset).toHaveBeenCalledWith('Fixture123!');
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  expect(close).not.toHaveBeenCalled();
  await act(async () => done());
  expect(close).toHaveBeenCalledTimes(1);
});
