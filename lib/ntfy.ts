import { sendWakeUpPing } from '@/lib/firebase-fcm';
import { derivePushTopic } from '@/lib/push-topic';

const NTFY_REQUEST_TIMEOUT_MS = 10_000;

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, '');
}

function buildAuthorizationHeader(): string | null {
  const token = process.env.NTFY_TOKEN?.trim();
  if (token) {
    return `Bearer ${token}`;
  }

  return null;
}

function encodeHeaderValue(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) {
    return value;
  }

  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

export async function sendPushNotification({
  accountId,
  messageId,
  subject,
  fromName,
}: {
  accountId: string;
  messageId: string;
  subject: string;
  fromName: string;
}): Promise<boolean> {
  const baseUrl = process.env.NTFY_URL?.trim();
  const authorization = buildAuthorizationHeader();

  if (!baseUrl || !authorization || !accountId.trim() || !messageId.trim()) {
    return false;
  }

  const topic = derivePushTopic(accountId);
  const url = `${trimTrailingSlashes(baseUrl)}/${encodeURIComponent(topic)}`;
  const normalizedSubject = (subject || '(No subject)').trim() || '(No subject)';
  const title = (fromName || 'New message').trim() || 'New message';
  const payload = JSON.stringify({
    messageId: messageId.trim(),
    accountId: accountId.trim(),
    subject: normalizedSubject,
    fromName: title,
  });

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: authorization,
      Title: encodeHeaderValue(title),
      Tags: 'email',
    },
    body: payload,
    signal: AbortSignal.timeout(NTFY_REQUEST_TIMEOUT_MS),
  });

  const responseText = await response.text();
  if (!response.ok) {
    throw new Error(`ntfy error ${response.status}: ${responseText}`);
  }

  try {
    await sendWakeUpPing({ topic });
  } catch (error) {
    // ntfy already accepted the notification; a failed wake-up ping must not
    // make the caller resend the same message into the topic.
    console.warn(
      '[ntfy] Wake-up ping failed:',
      error instanceof Error ? error.message : String(error)
    );
  }
  console.log('[ntfy] Push sent:', responseText);
  return true;
}
