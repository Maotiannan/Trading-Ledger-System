/** @jest-environment node */
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { isImportedEditor, verifyImportedPassword } from './collaboration-password';

const editor = {
  role: 'USER' as const, level: 4, disabledAt: null,
  collaborationLegacyId: randomUUID(), collaborationLogin: null,
  collaborationExplicit: true, collaborationFactory: false, ledgerAccess: false, contAccess: false,
};

function synthetic(value: string) {
  const salt = randomBytes(16).toString('hex');
  const password = ['w1', salt, scryptSync(value, salt, 64).toString('hex')].join(':');
  return { ...editor, password };
}

test('preserves the full source string, including multibyte characters at the boundary', async () => {
  const value = '水'.repeat(24) + randomUUID();
  const user = synthetic(value);
  expect(await verifyImportedPassword(user, value)).toBe(true);
  expect(await verifyImportedPassword(user, value.slice(0, 24))).toBe(false);
  expect(await verifyImportedPassword(user, value + 'x')).toBe(false);
  const limit = randomUUID().padEnd(256, 'p');
  const longest = synthetic(limit);
  expect(await verifyImportedPassword(longest, limit)).toBe(true);
  expect(await verifyImportedPassword(longest, limit + 'x')).toBe(false);
  expect(await verifyImportedPassword({...longest, password:longest.password.slice(0, -1)}, limit)).toBe(false);
});

test('the compatibility path cannot authorize a manager, a disabled user or another site', () => {
  expect(isImportedEditor(editor)).toBe(true);
  for (const change of [
    {role:'ADMIN' as const}, {level:3}, {disabledAt:new Date()}, {collaborationFactory:true},
    {ledgerAccess:true}, {contAccess:true}, {collaborationExplicit:false},
    {collaborationLogin:'mapped'}, {collaborationLegacyId:null},
  ]) expect(isImportedEditor({...editor, ...change})).toBe(false);
});
