import { createRoot } from 'react-dom/client';
import { SigningView } from './signing-view';
const id = location.pathname.split('/')[2];
const language = document.cookie.match(/(?:^|; *)NEXT_LOCALE=(en|zh)/)?.[1] || 'en';
document.documentElement.lang = language;
const tx = (zh: string, en: string) => language === 'zh' ? zh : en;
createRoot(document.getElementById('signing')!).render(<SigningView sessionId={id} tx={tx} />);
