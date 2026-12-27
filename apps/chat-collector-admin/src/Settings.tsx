import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import LinearProgress from '@mui/material/LinearProgress';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { FormEvent } from 'react';
import { useEffect, useState } from 'react';

import { request, type Settings as SettingsData } from './api';
import { Feedback, SectionHeading, useAction, useResource } from './common';

export default function Settings({
  active,
  revision,
  onChanged,
}: {
  active: boolean;
  revision: number;
  onChanged: () => void;
}) {
  const resource = useResource<SettingsData>('/settings', active, revision);
  const action = useAction(onChanged, active);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const incomplete = Boolean(username.trim()) !== Boolean(password);
  useEffect(() => {
    if (resource.data) {
      setUsername(resource.data.username ?? '');
    }
  }, [resource.data?.username]);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!resource.data || incomplete) {
      return;
    }
    const id = username.trim();
    if (
      await action.run(
        () =>
          request<SettingsData>('/settings', {
            method: 'PATCH',
            body: { username: id || null, password: id ? password : null },
          }),
        id ? 'SOOP 계정을 저장했습니다.' : 'SOOP 계정을 해제했습니다.',
      )
    ) {
      setUsername(id);
      setPassword('');
    }
  };

  const saveProxy = async (event: FormEvent) => {
    event.preventDefault();
    if (!resource.data) {
      return;
    }
    const regionProxyUrl = proxyUrl.trim() || null;
    if (
      await action.run(
        () =>
          request('/settings', { method: 'PATCH', body: { regionProxyUrl } }),
        regionProxyUrl
          ? '지역 제한 프록시를 저장했습니다.'
          : '지역 제한 프록시를 해제했습니다.',
      )
    ) {
      setProxyUrl('');
    }
  };

  return (
    <Stack spacing={3}>
      <SectionHeading
        description="변경한 설정은 다음 연결부터 적용됩니다. 이미 제한된 방송은 스트리머 탭에서 재시도해 주세요."
        title="수집 설정"
      >
        <Button
          disabled={resource.loading || action.busy}
          onClick={() => void resource.refresh()}
          variant="outlined"
        >
          새로고침
        </Button>
      </SectionHeading>
      <Feedback
        error={action.error || resource.error}
        success={action.success}
      />
      {resource.loading ? (
        <LinearProgress aria-label="수집 설정 조회 중" />
      ) : null}
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={4}>
        <Stack spacing={3} sx={{ flex: 1, minWidth: 0 }}>
          <Typography component="h2" variant="h6">
            SOOP 계정
          </Typography>
          <Stack
            direction="row"
            spacing={2}
            sx={{ justifyContent: 'space-between' }}
          >
            <Typography color="text.secondary">현재 계정</Typography>
            <Typography sx={{ overflowWrap: 'anywhere' }}>
              {resource.data ? (resource.data.username ?? '설정 없음') : '—'}
            </Typography>
          </Stack>
          <Stack
            direction="row"
            spacing={2}
            sx={{ justifyContent: 'space-between' }}
          >
            <Typography color="text.secondary">비밀번호</Typography>
            <Typography>
              {resource.data
                ? resource.data.passwordConfigured
                  ? '설정됨'
                  : '설정 없음'
                : '—'}
            </Typography>
          </Stack>
          <Divider />
          <Alert severity="info">
            인증이 필요한 방송 수집에 사용할 계정입니다.
          </Alert>
          <Stack
            component="form"
            onSubmit={(event) => void save(event)}
            spacing={3}
          >
            <TextField
              autoComplete="username"
              disabled={action.busy}
              label="SOOP 아이디"
              onChange={(event) => setUsername(event.target.value)}
              value={username}
            />
            <TextField
              autoComplete="new-password"
              disabled={action.busy}
              helperText="아이디와 비밀번호를 함께 입력해 주세요. 둘 다 비우고 저장하면 계정이 해제됩니다."
              label="SOOP 비밀번호"
              onChange={(event) => setPassword(event.target.value)}
              type="password"
              value={password}
            />
            <Button
              disabled={action.busy || !resource.data || incomplete}
              sx={{ alignSelf: 'flex-start' }}
              type="submit"
              variant="contained"
            >
              계정 저장
            </Button>
          </Stack>
        </Stack>
        <Stack spacing={3} sx={{ flex: 1, minWidth: 0 }}>
          <Typography component="h2" variant="h6">
            지역 제한 프록시
          </Typography>
          <Stack
            direction="row"
            spacing={2}
            sx={{ justifyContent: 'space-between' }}
          >
            <Typography color="text.secondary" sx={{ flexShrink: 0 }}>
              현재 프록시
            </Typography>
            <Typography sx={{ overflowWrap: 'anywhere' }}>
              {resource.data
                ? (resource.data.regionProxyOrigin ?? '설정 없음')
                : '—'}
            </Typography>
          </Stack>
          <Typography color="text.secondary">
            지역 제한으로 채팅방 정보를 받지 못한 경우에만 프록시로 다시
            조회합니다. 채팅 서버에는 직접 연결합니다.
          </Typography>
          <Divider />
          <Stack
            component="form"
            onSubmit={(event) => void saveProxy(event)}
            spacing={3}
          >
            <TextField
              autoComplete="new-password"
              disabled={action.busy}
              helperText="HTTP 또는 HTTPS 프록시 URL을 입력해 주세요. 비우고 저장하면 프록시가 해제됩니다."
              label="프록시 URL"
              onChange={(event) => setProxyUrl(event.target.value)}
              placeholder="http://user:password@proxy.example.com:3128"
              type="password"
              value={proxyUrl}
            />
            <Button
              disabled={action.busy || !resource.data}
              sx={{ alignSelf: 'flex-start' }}
              type="submit"
              variant="contained"
            >
              프록시 저장
            </Button>
          </Stack>
        </Stack>
      </Stack>
    </Stack>
  );
}
