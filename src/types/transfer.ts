export type TransferMode = 'p2p' | 'vault';

export type TransferStatus =
  | 'idle'
  | 'preparing'
  | 'waiting-peer'
  | 'connecting'
  | 'transferring'
  | 'paused'
  | 'verifying'
  | 'completed'
  | 'error';

export interface LaneMetrics {
  laneId: number;
  bytesTransferred: number;
  activeChunk: number | null;
  throughputMbps: number;
}

export interface FileManifest {
  sessionId: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  fileHash: string;
  encrypted: boolean;
  ivBase?: string;
  parallelLanes: number;
  createdAt: number;
}

export interface VaultSessionSummary {
  id: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  chunkSize: number;
  totalChunks: number;
  uploadedChunks: number;
  fileHash: string;
  encrypted: boolean;
  burnAfterDownload: boolean;
  downloadCount: number;
  createdAt: number;
  expiresAt: number;
  completed: boolean;
}

export interface EcosystemAppSpec {
  id: 'verbatim-studio' | 'clearcast-studio' | 'aetheris-tech' | 'ask-intros';
  name: string;
  domain: string;
  primaryPayload: string;
  typicalFileRange: string;
  preferredTransport: string;
  webhookEvent: string;
}
