import { AccountForm } from '../account-form';

export default async function Page({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams;
  return <AccountForm change failed={params.failed === '1'} done={params.done === '1'} />;
}
