import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { setWorkspaceApiAccount } from '@/components/workspace/api/client';
import { clearClientUserPreferences } from '@/components/workspace/modules/shared/user-preferences-cache';
import { invalidateLedgerData } from '@/components/workspace/modules/dashboard/ledger-data-revalidation';
import { clearReceiptNoSuggestionCache } from '@/components/workspace/modules/receipts/receipt-no-suggestion-cache';
import type { DepositPool } from '@/lib/prepayments/pool-types';

export type UserRole = 'ADMIN' | 'SALES' | 'USER';
export type WorkspaceView =
  | 'dashboard'
  | 'invoices'
  | 'orders'
  | 'receipts'
  | 'details'
  | 'swifts'
  | 'emails'
  | 'notifications'
  | 'whatsapp'
  | 'deletions'
  | 'users'
  | 'customers'
  | 'settings';
export type ReceiptStatus = 'SIGNING_PENDING' | 'SR_Received' | 'Waiting_SWIFT' | 'Bank_Transfer' | 'RECEIVED' | 'TRANSFERRED';
export type DetailStatus = 'Waiting_SWIFT' | 'Bank_Transfer' | 'RECEIVED' | 'ERROR';
export type SwiftStatus = 'Bank_Transfer' | 'RECEIVED' | 'ERROR';

export interface User {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  level?: number;
  parentId?: string | null;
  createdAt?: string;
  createdById?: string | null;
  disabledAt?: string | null;
  ledgerAccess?: boolean;
  collaborationExplicit?: boolean;
  collaborationFactory?: boolean;
  passwordUpgradePending?: boolean;
  contAccess?: boolean;
  sessionVersion?: number;
}

export interface Order {
  returnedUnmatched?:string;
  pendingRelocation?:boolean;
  relocationMarks?:string[];
  customerId?:string|null;
  id: string;
  orderNo: string;
  amount: number;
  orderBalance: number;
  roundingAdjustment?: number;
  invoice?: { id?: string; invNo: string | null } | null;
  customerMark?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customerCity?: string | null;
  needsCustomerFix?: boolean;
}

export interface Invoice {
  alias?: string | null;
  canRename?: boolean;
  deleteRevision?: string;
  depositPool?: DepositPool;
  id: string;
  invNo: string;
  invAmount: number;
  invBalance: number;
  shipDate?: string | null;
  releaseDate?: string | null;
  estimatedArrivalDate?: string | null;
  source?: {
    provider: 'MUCONT'; generationId: string | null; publicationSequence: number; appliedAt: string | null;
    revision: string | null; canResync: boolean; canDownloadBillOfLading: boolean;
    metadataStale: boolean; metadataAvailability: string; metadataReadAt: string | null; creditInsurance?: string; containerNo?: string;
  };
  orders: Order[];
  createdAt: string;
}

export interface Receipt {
  returnedDeposits?:import('./relocation/return-history').ReturnHistory[];
  pendingRelocation?:boolean;
  invoiceCancelled?: boolean;
  id: string;
  managedById?: string | null;
  receiptNo: string | null;
  date: string | null;
  tel: string | null;
  usd: number;
  invNo: string | null;
  orderNo: string | null;
  payer: string | null;
  customerMark?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  customerCity?: string | null;
  needsCustomerFix?: boolean;
  status: ReceiptStatus;
  imageUrl: string | null;
  imageName?: string | null;
  isDeposit: boolean;
  isMerged: boolean;
  note: string | null;
  balanceAfter?: number | null;
  paymentType?: import('./payment-type-classifier').PaymentTypeClassification;
  roundingAdjustment?: number;
  isSystemTransfer?: boolean;
  transferReference?: string | null;
  signedTransferState?: string | null;
  inheritedDetail?: boolean;
  transferSummary?: { transferred: string; reserved: string; remaining: string; targets: { receiptNo: string; amount: string }[] } | null;
  createdAt: string;
  creator: { id: string; name: string | null; email: string };
  order?: Order | null;
}

export interface DetailItem {
  id: string;
  mark: string | null;
  orderNo: string | null;
  amount: number;
  receiptId: string | null;
  receipt?: Receipt | null;
}

export interface Detail {
  id: string;
  agentId?: string | null;
  agent?: {
    id: string;
    companyName: string;
    companyAddress?: string | null;
    contactName?: string | null;
    contactPhone?: string | null;
  } | null;
  date: string | null;
  status: DetailStatus;
  sourceMode?: 'OCR' | 'DIRECT';
  imageUrl: string | null;
  imageName?: string | null;
  totalAmount: number;
  createdAt: string;
  creator: { id: string; name: string | null; email: string };
  items: DetailItem[];
  transferSummary?: {
    transferredAmount: number;
    remainingAmount: number;
    validSwiftCount: number;
    allReceived: boolean;
    swiftStatuses: string[];
  };
}

export interface Swift {
  detail?: { status: DetailStatus };
  id: string;
  detailId: string;
  amount: number;
  date: string | null;
  senderName: string | null;
  senderAddress: string | null;
  receiverName: string | null;
  receiverAccount: string | null;
  imageUrl: string | null;
  imageName?: string | null;
  status?: SwiftStatus;
  hasError: boolean;
  errorMessage: string | null;
  createdAt: string;
}

export interface DeletionRequest {
  id: string;
  targetType: 'RECEIPT' | 'DETAIL' | 'SWIFT';
  targetId: string;
  reason: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  requestedBy: string;
  approvedBy: string | null;
  createdAt: string;
  requester: { id: string; name: string | null; email: string };
  approver?: { id: string; name: string | null; email: string } | null;
}

interface AppState {
  // 用户状态
  user: User | null;
  setUser: (user: User | null) => void;
  
  // 当前视图
  currentView: WorkspaceView;
  setCurrentView: (view: WorkspaceView) => void;
  navigationPendingView: WorkspaceView | null;
  setNavigationPendingView: (view: WorkspaceView | null) => void;
  
  // 数据
  invoices: Invoice[];
  setInvoices: (invoices: Invoice[]) => void;
  
  receipts: Receipt[];
  setReceipts: (receipts: Receipt[]) => void;
  
  details: Detail[];
  setDetails: (details: Detail[]) => void;
  
  swifts: Swift[];
  setSwifts: (swifts: Swift[]) => void;
  
  deletionRequests: DeletionRequest[];
  setDeletionRequests: (requests: DeletionRequest[]) => void;
  
  users: User[];
  setUsers: (users: User[]) => void;
  
  // 加载状态
  loading: boolean;
  setLoading: (loading: boolean) => void;
  
  // Toast消息
  toastMessage: { type: 'success' | 'error' | 'info'; message: string } | null;
  setToastMessage: (message: { type: 'success' | 'error' | 'info'; message: string } | null) => void;
}

export const useStore = create<AppState>()(
  persist(
    (set) => ({
      // 用户状态
      user: null,
      setUser: (user) => {
        if (!setWorkspaceApiAccount(user?.id ?? null) && user) {
          set({ user });
          return;
        }
        clearClientUserPreferences();
        invalidateLedgerData();
        clearReceiptNoSuggestionCache();
        set({
          user, invoices: [], receipts: [], details: [], swifts: [],
          deletionRequests: [], users: [], navigationPendingView: null,
          loading: false, toastMessage: null,
        });
      },
      
      // 当前视图
      currentView: 'dashboard',
      setCurrentView: (currentView) => set({ currentView }),
      navigationPendingView: null,
      setNavigationPendingView: (navigationPendingView) => set({ navigationPendingView }),
      
      // 数据
      invoices: [],
      setInvoices: (invoices) => set({ invoices }),
      
      receipts: [],
      setReceipts: (receipts) => set({ receipts }),
      
      details: [],
      setDetails: (details) => set({ details }),
      
      swifts: [],
      setSwifts: (swifts) => set({ swifts }),
      
      deletionRequests: [],
      setDeletionRequests: (deletionRequests) => set({ deletionRequests }),
      
      users: [],
      setUsers: (users) => set({ users }),
      
      // 加载状态
      loading: false,
      setLoading: (loading) => set({ loading }),
      
      // Toast消息
      toastMessage: null,
      setToastMessage: (toastMessage) => set({ toastMessage }),
    }),
    {
      name: 'receipt-system-storage',
      partialize: (state) => ({ user: state.user }),
    }
  )
);
