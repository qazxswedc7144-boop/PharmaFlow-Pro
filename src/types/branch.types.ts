// src/types/branch.types.ts
import { Branch as DomainBranch, BranchTransferStatus as DomainBranchTransferStatus } from "../domain";

export type Branch = DomainBranch;

export interface BranchSettings {
  id: string;
  branchId: string;
  minStockLevelAlert: boolean;
  autoReorderTargetDays: number;
  createdAt: string;
  updatedAt: string;
}

export interface BranchInventory {
  id: string;
  branchId: string;
  productId: string;
  stockQuantity: number;
  reorderPoint: number;
  reorderQuantity: number;
  createdAt: string;
  updatedAt: string;
}

export type TransferStatus = DomainBranchTransferStatus;

export interface BranchTransfer {
  id: string;
  transferNumber: string;
  sourceBranchId: string;
  targetBranchId: string;
  sourceWarehouseId?: string;
  targetWarehouseId?: string;
  status: TransferStatus;
  reason?: string;
  createdBy?: string;
  approvedBy?: string;
  shippedBy?: string;
  receivedBy?: string;
  shippedAt?: string;
  receivedAt?: string;
  createdAt: string;
  updatedAt: string;
  items?: BranchTransferItem[];
}

export interface BranchTransferItem {
  id: string;
  transferId: string;
  productId: string;
  qty: number;
  receivedQty: number;
  batchNumber?: string;
  expiryDate?: string;
  createdAt: string;
}

export interface BranchUser {
  id: string;
  branchId: string;
  userId: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BranchMetrics {
  branchId: string;
  salesToday: number;
  salesTodayCount: number;
  inventoryValue: number;
  lowStockCount: number;
  totalProductsCount: number;
  syncStatus: 'ONLINE' | 'OFFLINE' | 'SYNCING' | 'DEGRADED';
}

