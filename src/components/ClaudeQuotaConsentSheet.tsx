import React from 'react';

import { useI18n } from '../i18n/useI18n';

import { ConsentSheet } from './ConsentSheet';

/** Confirms the Claude usage capture. Used by the Status page and by Settings. */
export const ClaudeQuotaConsentSheet: React.FC<
  Omit<React.ComponentProps<typeof ConsentSheet>, 'title' | 'points'>
> = (props) => {
  const { t } = useI18n();
  return (
    <ConsentSheet
      {...props}
      title={t('status.consent.title')}
      points={[
        t('status.consent.point1'),
        t('status.consent.point2'),
        t('status.consent.point3'),
        t('status.consent.point4'),
        t('status.consent.point5'),
      ]}
    />
  );
};
