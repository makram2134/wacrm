import { describe, it, expect } from 'vitest';

import {
  buildBackupPayload,
  buildBackupRecord,
  getDriveBackupStatus,
  isDriveConfigured,
  readDriveConfig,
} from './drive-backup';

const orders = [
  {
    id: 'o1',
    created_at: '2026-12-08T10:00:00Z',
    service_name: 'TikTok 1000 Likes',
    service_category: 'TikTok',
    quantity: 1,
    unit_price_rs: 150,
    total_rs: 150,
    status: 'delivered',
    contact_id: 'c1',
  },
];
const contacts = [
  {
    id: 'c1',
    name: 'Ali',
    phone: '03001234567',
    email: null,
    company: null,
    created_at: '2026-12-08T10:00:00Z',
  },
];

describe('isDriveConfigured', () => {
  it('is false with no credential and true only with one present', () => {
    expect(isDriveConfigured({})).toBe(false);
    expect(isDriveConfigured({ serviceAccountJson: '  ' })).toBe(false);
    expect(isDriveConfigured({ folderId: 'abc' })).toBe(false);
    expect(isDriveConfigured({ serviceAccountJson: '{"type":"service_account"}' })).toBe(true);
  });
});

describe('readDriveConfig', () => {
  it('reads the Drive env vars', () => {
    expect(
      readDriveConfig({
        GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON: '{"k":1}',
        GOOGLE_DRIVE_FOLDER_ID: 'folder1',
      })
    ).toEqual({
      serviceAccountJson: '{"k":1}',
      folderId: 'folder1',
    });
  });
});

describe('buildBackupPayload', () => {
  it('builds one CSV file per export type', () => {
    const payload = buildBackupPayload(orders, contacts, new Date('2026-12-08T10:00:00Z'));
    expect(payload.generatedAt).toBe('2026-12-08T10:00:00.000Z');
    expect(payload.files).toHaveLength(2);
    expect(payload.files[0].fileName).toBe('wacrm-backup-orders-2026-12-08.csv');
    expect(payload.files[0].content).toContain('TikTok 1000 Likes');
    expect(payload.files[1].fileName).toBe('wacrm-backup-contacts-2026-12-08.csv');
    expect(payload.files[1].content).toContain('03001234567');
  });
});

describe('buildBackupRecord', () => {
  it('records a not_configured attempt with no drive file id', () => {
    const payload = buildBackupPayload(orders, contacts, new Date('2026-12-08T10:00:00Z'));
    const record = buildBackupRecord('acct1', payload, 'not_configured', {
      errorMessage: 'Drive not configured',
    });
    expect(record).toEqual({
      account_id: 'acct1',
      status: 'not_configured',
      scope: 'orders+contacts',
      drive_file_id: null,
      file_names: [
        'wacrm-backup-orders-2026-12-08.csv',
        'wacrm-backup-contacts-2026-12-08.csv',
      ],
      error_message: 'Drive not configured',
    });
  });
});

describe('getDriveBackupStatus', () => {
  it('reports not_configured with a clear message when unconfigured', () => {
    const status = getDriveBackupStatus({});
    expect(status.configured).toBe(false);
    expect(status.status).toBe('not_configured');
    expect(status.message).toContain('not configured');
    expect(status.message).toContain('No file was uploaded to Drive');
  });

  it('never claims a backup happened when unconfigured', () => {
    const status = getDriveBackupStatus({});
    expect(status.message).not.toMatch(/backup succeeded|successfully backed up|backup complete/i);
    expect(status.message).toContain('No file was uploaded to Drive');
  });
});
