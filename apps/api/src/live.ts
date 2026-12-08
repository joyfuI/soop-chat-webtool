import type { RestrictedRoomReason } from 'soop-chat';
import { BroadcastOfflineError, RestrictedRoomError } from 'soop-chat';
import * as z from 'zod';

const liveApi = 'https://live.sooplive.com/afreeca/player_live_api.php';
const streamManager =
  'https://livestream-manager.sooplive.com/broad_stream_assign.html';

const integer = z.union([
  z.int(),
  z
    .string()
    .regex(/^-?\d+$/)
    .transform(Number),
]);
const broadcastField = z.union([z.int(), z.string()]).nullish();
const channelSchema = z.object({
  RESULT: integer,
  BNO: broadcastField,
  BPWD: z.string().nullish(),
  AID: z.string().nullish(),
  BTYPE: broadcastField,
  GRADE: broadcastField,
  P_MIN_TIER: broadcastField,
});
const liveResponse = z.union([
  z.object({ CHANNEL: channelSchema }).transform(({ CHANNEL }) => CHANNEL),
  channelSchema,
]);
const assignmentResponse = z.object({
  result: integer,
  view_url: z.string().nullish(),
});

const restrictions: Partial<Record<number, RestrictedRoomReason>> = {
  [-2]: 'region',
  [-3]: 'blacklisted',
  [-4]: 'kicked',
  [-5]: 'suspended',
  [-6]: 'adult',
  [-8]: 'adult',
  [-10]: 'ticketRequired',
  [-11]: 'loginRequired',
  [-12]: 'ticketRequired',
  [-13]: 'region',
  [-14]: 'subscriptionPlus',
  [-1988]: 'password',
  [-1987]: 'adult',
  [-1961]: 'ticketRequired',
  [-1953]: 'subscriptionPlus',
  [-1952]: 'subscriptionPlus',
};

const checkResult = (result: number, streamerId: string) => {
  if (result === 1) {
    return;
  }
  if (result === 0 || result === -1989) {
    throw new BroadcastOfflineError(streamerId);
  }
  const restriction = restrictions[result];
  if (restriction) {
    throw new RestrictedRoomError(restriction);
  }
  throw new Error(`SOOP live API returned RESULT=${result}.`);
};

export const resolveLivePlayback = async (
  streamerId: string,
  {
    roomPassword,
    authTicket,
    signal,
  }: {
    roomPassword: string | undefined;
    authTicket: string | undefined;
    signal: AbortSignal;
  },
) => {
  const requestChannel = async (type: 'live' | 'aid', bno = '') => {
    const response = await fetch(liveApi, {
      method: 'POST',
      headers: authTicket ? { Cookie: `AuthTicket=${authTicket}` } : {},
      body: new URLSearchParams({
        bid: streamerId,
        bno,
        type,
        ...(roomPassword === undefined ? {} : { pwd: roomPassword }),
        player_type: 'html5',
        stream_type: 'common',
        quality: 'hd',
        mode: 'landing',
      }),
      signal,
    });
    if (response.status === 401) {
      throw new RestrictedRoomError('loginRequired');
    }
    if (response.status === 403) {
      throw new RestrictedRoomError('unknown');
    }
    if (!response.ok) {
      throw new Error(`SOOP live API returned ${response.status}.`);
    }
    return liveResponse.parse(await response.json());
  };

  const channel = await requestChannel('live');
  checkResult(channel.RESULT, streamerId);
  const broadNo = z
    .string()
    .regex(/^[1-9]\d*$/)
    .parse(String(channel.BNO));
  const passwordRequired = channel.BPWD === 'Y';
  const subscriptionOnly = Number(channel.P_MIN_TIER) > 0;
  if (passwordRequired && !roomPassword) {
    throw new RestrictedRoomError('password');
  }
  if (Number(channel.GRADE) === 19 && !authTicket) {
    throw new RestrictedRoomError('adult');
  }
  if (subscriptionOnly && !authTicket) {
    throw new RestrictedRoomError('subscriptionPlus');
  }
  if (Number(channel.BTYPE) === 40) {
    throw new RestrictedRoomError('ticketRequired');
  }

  const key = await requestChannel('aid', broadNo);
  if (passwordRequired && key.RESULT === 0) {
    throw new RestrictedRoomError(
      'password',
      'SOOP rejected the room password.',
    );
  }
  checkResult(key.RESULT, streamerId);
  if (!key.AID) {
    throw new Error('SOOP live API omitted AID.');
  }

  const assignmentUrl = new URL(streamManager);
  assignmentUrl.searchParams.set(
    'return_type',
    subscriptionOnly ? 'lg_cdn_mobile_web_subscribe' : 'lg_cdn_mobile_web',
  );
  assignmentUrl.searchParams.set('broad_key', `${broadNo}-common-master-hls`);

  const assignment = await fetch(assignmentUrl, { signal });
  if (assignment.status === 401 || assignment.status === 403) {
    throw new RestrictedRoomError(
      subscriptionOnly ? 'subscriptionPlus' : 'unknown',
    );
  }
  if (!assignment.ok) {
    throw new Error(`SOOP stream manager returned ${assignment.status}.`);
  }
  const { result, view_url } = assignmentResponse.parse(
    await assignment.json(),
  );
  if (result !== 1 || !view_url) {
    if (subscriptionOnly) {
      throw new RestrictedRoomError('subscriptionPlus');
    }
    throw new Error('SOOP stream manager omitted the playback URL.');
  }

  const hlsUrl = new URL(view_url);
  if (
    hlsUrl.protocol !== 'https:' ||
    hlsUrl.port ||
    hlsUrl.username ||
    hlsUrl.password ||
    !/^live-mobileweb-[a-z0-9-]+\.sooplive\.com$/.test(hlsUrl.hostname)
  ) {
    throw new Error('SOOP stream manager returned an unexpected CDN host.');
  }
  hlsUrl.searchParams.set('aid', key.AID);

  const playlist = await fetch(hlsUrl, { signal });
  if (playlist.status === 401 || playlist.status === 403) {
    throw new RestrictedRoomError(
      subscriptionOnly ? 'subscriptionPlus' : 'unknown',
    );
  }
  if (!playlist.ok || !(await playlist.text()).startsWith('#EXTM3U')) {
    throw new Error('SOOP CDN did not return an HLS playlist.');
  }
  return { broadNo, hlsUrl: hlsUrl.href };
};
