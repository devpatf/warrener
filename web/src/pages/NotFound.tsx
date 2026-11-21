import { useNavigate } from 'react-router';
import { useT } from '../i18n';
import { Button } from '../ui/Button';
import { EmptyState, Page } from '../ui/layout';

export function NotFound() {
  const t = useT();
  const navigate = useNavigate();
  return (
    <Page>
      <EmptyState
        title={t.common.notFound}
        text={t.common.notFoundText}
        actions={
          <Button variant="primary" onClick={() => navigate('/')}>
            {t.common.goOverview}
          </Button>
        }
      />
    </Page>
  );
}
