import { uiPlural, uiText, uiTimepickerLabels } from 'src/app/i18n/messages';
import { Component, OnInit, NgZone } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { UserI, UserRole } from 'src/app/interfaces/users';
import { AuthService, type BackupRetentionPolicy } from 'src/app/services/auth.service';

type BackupRetentionForm = {
  mode: BackupRetentionPolicy['mode'];
  includeManual: boolean;
  keepLast: number; maxAgeDays: number;
  daily: number; weekly: number; monthly: number; yearly: number;
};
import { ManagedHostingService, ManagedHostingInfo } from 'src/app/services/managed-hosting.service';
import { environment } from 'src/environments/environment';
import { TimepickerUI, type ConfirmEventData } from 'timepicker-ui';
import { ServerBackupService } from 'src/app/services/server-backup.service';
import { UserPreferencesService } from 'src/app/services/user-preferences.service';


@Component({
    selector: 'app-user-management',
    templateUrl: './user-management.component.html',
    styleUrls: ['../auth-shared.scss', './user-management.component.scss'],
    standalone: false
})
export class UserManagementComponent implements OnInit {
  users: UserI[] = [];
  username = '';
  displayName = '';
  displayNameTouched = false;
  password = '';
  email = '';
  role: UserRole = 'user';
  error = '';
  success = '';
  isSaving = false;

  // Registration settings
  selfRegistrationEnabled = false;
  requireApproval = true;
  isSavingRegistration = false;

  // Invite by email - hidden entirely unless an email server is
  // configured (KEPT_SMTP_*), and the actual "invite" form only shows
  // once this admin has explicitly flipped the toggle on for this instance.
  smtpConfigured = false;
  inviteByEmailEnabled = false;
  isSavingInviteSetting = false;
  inviteEmail = '';
  inviteRole: UserRole = 'user';
  isSendingInvite = false;
  inviteError = '';
  inviteSuccess = '';
  createError = '';
  createSuccess = '';

  // Per-user role change state
  confirmRoleUserId: number | null = null;
  roleFeedback: { userId: number; error: boolean; text: string } | null = null;
  isChangingRole = false;

  // Per-user password reset state
  resetPasswordUserId: number | null = null;
  resetPasswordValue = '';
  resetPasswordError = '';
  resetPasswordSuccess = '';
  isResettingPassword = false;
  
  // Backup management
  backupSchedule = 'none';
  backupTime = '03:00';
  absolutePath = '';
  lastAutomatedAt: string | null = null;
  lastManualAt: string | null = null;
  backupFiles: any[] = [] as any[];
  isBackingUp = false;
  
  automatedBackupError = '';
  automatedBackupSuccess = '';
  manualBackupError = '';
  manualBackupSuccess = '';

  // Backup retention (issue #171). Every mode's numbers are kept so switching
  // modes back and forth doesn't lose what the admin typed.
  retention: BackupRetentionForm = { mode: 'all', includeManual: false, keepLast: 14, maxAgeDays: 30, daily: 7, weekly: 4, monthly: 12, yearly: 0 };
  retentionError = '';
  retentionSuccess = '';
  isSavingRetention = false;

  confirmDeleteUserId: number | null = null;




  private backupTimePicker?: TimepickerUI;



  // Version / update info shown in the About section
  versionInfo: { current: string; latest: string | null; isOutdated: boolean; releaseUrl: string | null; checkedAt: string | null; checkError: string | null } | null = null;

  // Managed-hosting metadata, when this instance is run by a provider
  // rather than self-hosted.
  managedHosting: ManagedHostingInfo | null = null;

  constructor(
    public auth: AuthService,
    private zone: NgZone,
    private http: HttpClient,
    private managedHostingService: ManagedHostingService,
    private serverBackup: ServerBackupService,
    public preferences: UserPreferencesService
  ) { }

  async loadManagedHosting() {
    this.managedHosting = await this.managedHostingService.info();
  }

  async loadVersionInfo() {
    try {
      const data: any = await firstValueFrom(
        this.http.get(`${environment.apiUrl}/admin/update-status`, { headers: this.auth.authHeaders() })
      );
      this.versionInfo = {
        current: data.current,
        latest: data.latest,
        isOutdated: !!data.isOutdated,
        releaseUrl: data.releaseUrl,
        checkedAt: data.checkedAt,
        checkError: data.checkError
      };
    } catch {
      this.versionInfo = null;
    }
  }

  onUsernameChange(value: string) {
    this.username = value;
    if (!this.displayNameTouched) this.displayName = value;
  }

  onDisplayNameInput() {
    this.displayNameTouched = true;
  }

  async loadUsers() {
    this.users = await this.auth.listUsers();
  }

  async loadRegistrationSettings() {
    try {
      const settings = await this.auth.getRegistrationSettings();
      this.selfRegistrationEnabled = settings.selfRegistrationEnabled;
      this.requireApproval = settings.requireApproval;
    } catch {}
  }

  // Shown under the form, not at the top of the page, so it's seen (#209).
  async createUser() {
    this.error = '';
    this.success = '';
    this.createError = '';
    this.createSuccess = '';
    this.isSaving = true;
    try {
      await this.auth.createManagedUser(this.username, this.displayName, this.password, this.role, this.email || undefined);
      this.username = '';
      this.displayName = '';
      this.displayNameTouched = false;
      this.password = '';
      this.email = '';
      this.role = 'user';
      this.createSuccess = uiText('user_management.user_created');
      await this.loadUsers();
    } catch (error) {
      this.createError = this.getErrorMessage(error, 'Could not create user.');
    } finally {
      this.isSaving = false;
    }
  }

  async confirmDeleteUser(user: UserI) {
    this.confirmDeleteUserId = user.id || null;
  }

  async cancelDeleteUser() {
    this.confirmDeleteUserId = null;
  }

  async deleteUser(user: UserI) {
    this.error = '';
    this.success = '';
    this.confirmDeleteUserId = null;
    try {
      await this.auth.deleteUser(user);
      this.success = uiText('user_management.user_value0_deleted', { value0: (user.username) });
      await this.loadUsers();
    } catch (error) {
      this.error = this.getErrorMessage(error, 'Could not delete user.');
    }
  }


  async toggleUserEnabled(user: UserI) {
    this.error = '';
    this.success = '';
    try {
      const updated = await this.auth.adminToggleUserEnabled(user.id!, !user.enabled);
      this.success = updated.enabled ? (uiText('user_management.value0_has_been_approved', { value0: (user.displayName) })) : (uiText('user_management.value0_has_been_disabled', { value0: (user.displayName) }));
      await this.loadUsers();
    } catch (error) {
      this.error = this.getErrorMessage(error, 'Could not update user status.');
    }
  }

  // Promote to admin or make a regular user, after a confirmation on the row (#210).
  openRoleChange(user: UserI) {
    this.confirmRoleUserId = this.confirmRoleUserId === user.id ? null : user.id ?? null;
    this.roleFeedback = null;
  }

  async changeRole(user: UserI) {
    const role: UserRole = user.role === 'admin' ? 'user' : 'admin';
    const name = user.displayName || user.username;
    this.isChangingRole = true;
    try {
      await this.auth.adminSetUserRole(user.id!, role);
      this.roleFeedback = { userId: user.id!, error: false, text: role === 'admin'
        ? uiText('user_management.value0_is_now_an_administrator', { value0: name })
        : uiText('user_management.value0_is_now_a_regular_user', { value0: name }) };
      await this.loadUsers();
    } catch (error) {
      this.roleFeedback = { userId: user.id!, error: true, text: this.getErrorMessage(error, 'Could not change the role.') };
    } finally {
      this.confirmRoleUserId = null;
      this.isChangingRole = false;
    }
  }

  openResetPassword(userId: number) {
    this.resetPasswordUserId = this.resetPasswordUserId === userId ? null : userId;
    this.resetPasswordValue = '';
    this.resetPasswordError = '';
    this.resetPasswordSuccess = '';
  }

  async submitResetPassword(userId: number) {
    this.resetPasswordError = '';
    this.resetPasswordSuccess = '';
    if (this.resetPasswordValue.length < 8) {
      this.resetPasswordError = uiText('user_management.password_must_be_at_least_8_characters');
      return;
    }
    this.isResettingPassword = true;
    try {
      await this.auth.adminResetPassword(userId, this.resetPasswordValue);
      this.resetPasswordSuccess = uiText('user_management.password_has_been_reset');
      this.resetPasswordValue = '';
    } catch (error) {
      this.resetPasswordError = this.getErrorMessage(error, 'Could not reset password.');
    } finally {
      this.isResettingPassword = false;
    }
  }

  async saveRegistrationSettings() {
    this.isSavingRegistration = true;
    try {
      const result = await this.auth.saveRegistrationSettings({
        selfRegistrationEnabled: this.selfRegistrationEnabled,
        requireApproval: this.requireApproval
      });
      this.selfRegistrationEnabled = result.selfRegistrationEnabled;
      this.requireApproval = result.requireApproval;
    } catch {}
    this.isSavingRegistration = false;
  }

  async loadInviteSettings() {
    try {
      const settings = await this.auth.getInviteSettings();
      this.smtpConfigured = settings.smtpConfigured;
      this.inviteByEmailEnabled = settings.inviteByEmailEnabled;
    } catch {}
  }

  async toggleInviteByEmail() {
    this.isSavingInviteSetting = true;
    try {
      const result = await this.auth.saveInviteSettings({ inviteByEmailEnabled: this.inviteByEmailEnabled });
      this.inviteByEmailEnabled = result.inviteByEmailEnabled;
    } catch (error) {
      this.inviteByEmailEnabled = !this.inviteByEmailEnabled; // revert the optimistic toggle
      this.inviteError = this.getErrorMessage(error, 'Could not update this setting.');
    } finally {
      this.isSavingInviteSetting = false;
    }
  }

  async sendInvite() {
    this.inviteError = '';
    this.inviteSuccess = '';
    this.isSendingInvite = true;
    try {
      await this.auth.inviteUser(this.inviteEmail, this.inviteRole);
      this.inviteSuccess = uiText('user_management.invitation_sent_to_value0', { value0: (this.inviteEmail) });
      this.inviteEmail = '';
      this.inviteRole = 'user';
    } catch (error) {
      this.inviteError = this.getErrorMessage(error, 'Could not send the invitation.');
    } finally {
      this.isSendingInvite = false;
    }
  }

  async loadBackupStatus() {
    try {
      const status = await this.auth.getBackupStatus();
      this.backupSchedule = status.schedule;
      this.backupTime = status.backupTime;
      this.absolutePath = status.absolutePath;
      this.lastAutomatedAt = status.lastAutomatedAt;
      this.lastManualAt = status.lastManualAt;
      this.backupFiles = status.files;
      if (status.retention) this.retention = { ...this.retention, ...status.retention };
    } catch {}
  }

  private retentionPolicy(): BackupRetentionPolicy {
    const r = this.retention;
    const includeManual = !!r.includeManual;
    if (r.mode === 'count') return { mode: 'count', keepLast: Number(r.keepLast), includeManual };
    if (r.mode === 'age') return { mode: 'age', maxAgeDays: Number(r.maxAgeDays), includeManual };
    if (r.mode === 'smart') return { mode: 'smart', daily: Number(r.daily) || 0, weekly: Number(r.weekly) || 0,
      monthly: Number(r.monthly) || 0, yearly: Number(r.yearly) || 0, includeManual };
    return { mode: 'all', includeManual: false };
  }

  retentionSummary() {
    const r = this.retention;
    const scope = r.includeManual ? uiText('user_management.retention_scope_all') : uiText('user_management.retention_scope_scheduled');
    if (r.mode === 'count') return uiText('user_management.retention_summary_count', { count: r.keepLast, scope });
    if (r.mode === 'age') return uiText('user_management.retention_summary_age', { days: r.maxAgeDays, scope });
    if (r.mode === 'smart') return uiText('user_management.retention_summary_smart', {
      daily: r.daily || 0, weekly: r.weekly || 0, monthly: r.monthly || 0, yearly: r.yearly || 0, scope });
    return uiText('user_management.retention_summary_all');
  }

  async saveBackupRetention() {
    this.retentionError = '';
    this.retentionSuccess = '';
    this.isSavingRetention = true;
    try {
      const result = await this.auth.saveBackupRetention(this.retentionPolicy());
      this.retention = { ...this.retention, ...result.retention };
      this.retentionSuccess = !result.applied
        ? uiText('user_management.retention_saved_applies_after_backup')
        : result.deleted.length
          ? uiPlural('user_management.retention_saved_removed', result.deleted.length)
          : uiText('user_management.retention_saved');
      if (result.deleted.length) await this.loadBackupStatus();
    } catch (error) {
      this.retentionError = this.getErrorMessage(error, 'Could not save the retention policy.');
    } finally {
      this.isSavingRetention = false;
    }
  }


  async changeBackupSchedule(schedule: string) {
    this.automatedBackupError = '';
    this.automatedBackupSuccess = '';
    try {
      await this.auth.saveBackupSchedule(schedule, this.backupTime);
      this.backupSchedule = schedule;
      this.automatedBackupSuccess = uiText('user_management.backup_schedule_updated_to_value0', { value0: (schedule) });
      // The time-picker input is rendered conditionally on schedule !== 'none'.
      // Re-init after the *ngIf reveals it, otherwise the picker never binds.
      if (schedule !== 'none') {
        setTimeout(() => this.initBackupTimePicker(), 0);
      }
    } catch (error) {
      this.automatedBackupError = this.getErrorMessage(error, 'Could not update backup schedule.');
    }
  }



  initBackupTimePicker() {
    const timeInput = document.getElementById('backupTimeInput') as HTMLElement;
    if (!timeInput) return;
    // If we already have a picker bound, dispose so we don't stack listeners
    // when the input element is re-created (e.g. user toggles schedule none
    // -> daily -> none -> daily). The library doesn't expose a clean
    // teardown, so just drop our reference and rebind.
    this.backupTimePicker = undefined;

    this.backupTimePicker = new TimepickerUI(timeInput, {
      labels: uiTimepickerLabels(),
      clock: {
        currentTime: { time: new Date(), updateInput: false }
      },
      ui: {
        theme: document.body.classList.contains('light-theme') ? 'basic' : 'dark',
        editable: true
      },
      callbacks: {
        onConfirm: (data: ConfirmEventData) => {
          this.zone.run(async () => {
            const hour = String(data.hour || '').padStart(2, '0');
            const min = String(data.minutes || '').padStart(2, '0');
            const ampm = data.type;
            
            let h = parseInt(hour);
            if (ampm === 'PM' && h < 12) h += 12;
            if (ampm === 'AM' && h === 12) h = 0;
            
            const newTime = `${String(h).padStart(2, '0')}:${min}`;
            this.backupTime = newTime;
            
            try {
              await this.auth.saveBackupSchedule(this.backupSchedule, this.backupTime);
              this.automatedBackupSuccess = uiText('user_management.backup_time_updated_to_value0_value1_value2', { value0: (data.hour), value1: (data.minutes), value2: (data.type) });
            } catch (error) {
              this.automatedBackupError = this.getErrorMessage(error, 'Could not update backup time.');
            }


          });
        }
      }
    });
    this.backupTimePicker.create();

  }

  openBackupTimePicker() {
    // Lazy-init if the picker hasn't been bound yet (covers the case where
    // the schedule was 'none' on page load, so the input wasn't in the DOM
    // when ngOnInit ran).
    if (!this.backupTimePicker) {
      this.initBackupTimePicker();
    }
    this.backupTimePicker?.open();
  }



  async runBackupNow() {
    this.isBackingUp = true;
    this.manualBackupError = '';
    this.manualBackupSuccess = '';
    try {
      await this.serverBackup.createAndDownload();
      this.manualBackupSuccess = uiText('user_management.full_backup_ready_save_the_downloaded_file_somewhere_private');
      await this.loadBackupStatus();
    } catch (error) {
      this.manualBackupError = this.getErrorMessage(error, 'Manual backup failed.');
    } finally {
      this.isBackingUp = false;
    }
  }




  async deleteBackup(filename: string) {
    if (!confirm(uiText('user_management.are_you_sure_you_want_to_delete_this_backup'))) return;
    try {
      await this.auth.deleteBackup(filename);
      await this.loadBackupStatus();
    } catch {}
  }

  async downloadBackup(filename: string, size: number) {
    this.manualBackupError = '';
    try { await this.serverBackup.download(filename, size); }
    catch (error) {
      this.auth.notifySessionExpired(error);
      this.manualBackupError = this.getErrorMessage(error, 'Could not download the backup.');
    }
  }

  formatSize(bytes: number) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }


  ngOnInit(): void {
    this.loadUsers();
    this.loadRegistrationSettings();
    this.loadInviteSettings();
    this.loadVersionInfo();
    this.loadManagedHosting();
    this.loadBackupStatus().then(() => {
      setTimeout(() => this.initBackupTimePicker(), 500);
    });
  }

  async disableUser2fa(userId: number) {
    if (!confirm(uiText('user_management.are_you_sure_you_want_to_disable_2fa_for_this_user_they_will_be_a'))) return;
    
    this.error = '';
    this.success = '';
    try {
      await this.auth.disableUser2fa(userId);
      this.success = uiText('user_management.2fa_has_been_disabled_for_the_user');
      await this.loadUsers();
    } catch (error) {
      this.error = this.getErrorMessage(error, 'Could not disable 2FA.');
    }
  }

  private getErrorMessage(error: any, fallback: string) {
    return error?.error?.error || (error instanceof Error ? error.message : fallback);
  }

}
