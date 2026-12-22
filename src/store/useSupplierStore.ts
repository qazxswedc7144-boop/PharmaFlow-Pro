import { create } from 'zustand';
import { Supplier } from '@/types';
import { SupplierRepository } from '@/database/repositories/SupplierRepository';
import { useAuthStore } from '@/store/authStore';

interface SupplierState {
  suppliers: Supplier[];
  suppliersLoaded: boolean;
  loadRequestId: number;
  setSuppliers: (suppliers: Supplier[]) => void;
  resetSuppliers: () => void;
  loadSuppliers: () => Promise<void>;
}

export const useSupplierStore = create<SupplierState>((set, get) => ({
  suppliers: [],
  suppliersLoaded: false,
  loadRequestId: 0,
  setSuppliers: (suppliers) => set({ suppliers }),
  resetSuppliers: () => set(state => ({
    suppliers: [],
    suppliersLoaded: false,
    loadRequestId: state.loadRequestId + 1
  })),
  loadSuppliers: async () => {
    const requestId = get().loadRequestId + 1;
    set({ suppliersLoaded: false, loadRequestId: requestId });
    try {
      const suppliers = await SupplierRepository.getSuppliers();
      if (get().loadRequestId === requestId) {
        set({ suppliers, suppliersLoaded: true });
      }
    } catch (error) {
      if (get().loadRequestId === requestId) set({ suppliersLoaded: false });
      throw error;
    }
  },
}));

useAuthStore.subscribe((state, previousState) => {
  const sessionChanged =
    state.isAuthenticated !== previousState.isAuthenticated ||
    state.tenantId !== previousState.tenantId ||
    (state.user?.id ?? null) !== (previousState.user?.id ?? null);
  if (sessionChanged) useSupplierStore.getState().resetSuppliers();
});
