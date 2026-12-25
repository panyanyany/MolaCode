// 共享附件公开字段投影：统一剥离服务端存储绝对路径，供普通发送、追加与待发队列复用。

export interface PublicAttachmentMeta {
  id: string;
  kind: 'file' | 'image';
  filename?: string;
  mime?: string;
  size?: number;
  createdAt?: string;
  expiresAt?: string;
  storageState?: string;
}

/** 将内部已解析附件裁剪为可落盘或可广播的公开元数据。 */
export function projectPublicAttachments(attachments: any[]): PublicAttachmentMeta[] {
  if (!Array.isArray(attachments)) return [];
  return attachments.map((attachment) => ({
    id: String(attachment?.id || ''),
    kind: attachment?.kind === 'file' ? 'file' : 'image',
    ...(attachment?.filename !== undefined ? { filename: attachment.filename } : {}),
    ...(attachment?.mime !== undefined ? { mime: attachment.mime } : {}),
    ...(attachment?.size !== undefined ? { size: attachment.size } : {}),
    ...(attachment?.createdAt !== undefined ? { createdAt: attachment.createdAt } : {}),
    ...(attachment?.expiresAt !== undefined ? { expiresAt: attachment.expiresAt } : {}),
    ...(attachment?.storageState !== undefined ? { storageState: attachment.storageState } : {}),
  }));
}
