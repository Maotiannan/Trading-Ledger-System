import { contFetch } from '@/lib/integrations/cont-transport';
import { isUnsafePlaceholder } from '@/lib/security-config';
import { createApiError } from '@/lib/api-error';

export const conflict=()=>createApiError({code:'CONFLICT',status:409,message:'交接状态未确认或范围已变化，请查询原操作后重试'});
export const denied=()=>createApiError({code:'FORBIDDEN',status:403,message:'无权交接该范围'});

export async function callContHandover(action:'preview'|'execute'|'status',body:object) {
  const token=process.env.MUCONT_HANDOVER_SERVICE_TOKEN?.trim();
  const base=process.env.MUCONT_HANDOVER_BASE_URL;
  if (!base || !token || isUnsafePlaceholder(token) || token.length<32 || token===process.env.MUCONT_STAFF_SERVICE_TOKEN?.trim()) throw denied();
  const url=new URL('/integrations/muledger/v1/handovers/'+action,base);
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password) throw denied();
  const res=await contFetch(url,{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(7000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)}).catch(()=>null);
  if (action==='status' && res?.status===404) return null;
  if (!res?.ok) throw conflict();
  return res.json();
}
