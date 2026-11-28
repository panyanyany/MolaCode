export type AgyPermissionOption = {
  optionId: string;
  kind: 'allow_once' | 'reject_once';
  name: string;
};

export type AgyPermissionView = {
  requestId: string;
  title: string;
  detail: string;
  options: AgyPermissionOption[];
};

export type AgyPermissionState = {
  type: 'agy_permission_state';
  sessionId: string;
  requests: AgyPermissionView[];
};
