-- Manual recovery after correcting the client. Keep longer server-directed
-- delays, other failures, RSS state and historical observations intact.
UPDATE sync SET retryAt=0, failures=0
WHERE account IN ('menya6tousei','oyobidashi6star')
  AND failures>0 AND retryAt>unixepoch()*1000
  AND EXISTS (
    SELECT 1 FROM poll_log p
    WHERE p.account=sync.account AND p.provider='fx' AND p.status=401
      AND p.retryAt=sync.retryAt
      AND p.startedAt BETWEEN (unixepoch()-900)*1000 AND (unixepoch()-60)*1000
      AND p.retryAt<=p.startedAt+min(15,1 << min(sync.failures-1,4))*60000
      AND NOT EXISTS (
        SELECT 1 FROM poll_log later WHERE later.account=p.account
          AND later.startedAt>=p.startedAt AND later.id>p.id
          AND (later.provider='fx' OR later.status=429)
      )
  );
