export type WorkspaceEntry = {
  name: string;
  kind: 'directory' | 'file';
  size?: number;
};

export type WorkspaceFilePage = {
  entries: WorkspaceEntry[];
  hasMore: boolean;
};
