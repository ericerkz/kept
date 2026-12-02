
import { NgModule } from '@angular/core';
import { RouterModule, Routes } from '@angular/router';
import { MainComponent } from './components/main/main.component';
import { LoginComponent } from './components/auth/login/login.component';
import { RegisterComponent } from './components/auth/register/register.component';
import { InviteAcceptComponent } from './components/auth/invite-accept/invite-accept.component';
import { SetupComponent } from './components/auth/setup/setup.component';
import { UserManagementComponent } from './components/auth/user-management/user-management.component';
import { SettingsComponent } from './components/settings/settings.component';
import { AdminGuard, AuthGuard, LoginGuard, SetupGuard } from './services/auth.guard';
import { QuickAddGuard } from './services/quick-add.service';

import { WelcomeComponent } from './components/auth/welcome/welcome.component';

const routes: Routes = [
  { path: 'welcome', component: WelcomeComponent },
  { path: "setup", component: SetupComponent, canActivate: [SetupGuard] },
  { path: "login", component: LoginComponent, canActivate: [LoginGuard] },
  { path: "register", component: RegisterComponent, canActivate: [LoginGuard] },
  { path: "invite/:token", component: InviteAcceptComponent, canActivate: [LoginGuard] },
  { path: "users", component: UserManagementComponent, canActivate: [AdminGuard] },
  { path: "settings", component: SettingsComponent, canActivate: [AuthGuard] },
  { path: "", component: MainComponent, canActivate: [AuthGuard] },
  { path: "new", component: MainComponent, canActivate: [QuickAddGuard] },
  { path: "archive", component: MainComponent, canActivate: [AuthGuard] },
  { path: "trash", component: MainComponent, canActivate: [AuthGuard] },
  { path: "reminders", component: MainComponent, canActivate: [AuthGuard] },
  { path: "attachments", component: MainComponent, canActivate: [AuthGuard] },
  { path: "shared", component: MainComponent, canActivate: [AuthGuard] },
  { path: "shared-binder/:id", component: MainComponent, canActivate: [AuthGuard] },
  { path: "binder/:name", component: MainComponent, canActivate: [AuthGuard] },
  { path: "label/:name", component: MainComponent, canActivate: [AuthGuard] },
  { path: "**", redirectTo: "" },
];

@NgModule({
  imports: [RouterModule.forRoot(routes, { anchorScrolling: 'enabled' })],
  exports: [RouterModule]
})
export class AppRoutingModule { }
