export type AgyOptionKind = 'model' | 'effort';

export type AgyOption = {
  current: string;
  choices: { value: string; label: string }[];
};

export type AgySessionOptions = Partial<Record<AgyOptionKind, AgyOption>>;

export type AgySessionOptionsMessage = {
  type: 'agy_session_options';
  sessionId: string;
  options?: AgySessionOptions;
  error?: string;
};
