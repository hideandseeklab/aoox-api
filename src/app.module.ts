import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { DaemonUnreachableFilter } from './modules/docker/daemon-unreachable.filter';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ApiTokenModule } from './modules/api-token/api-token.module';
import { AuditLogModule } from './modules/audit-log/audit-log.module';
import { ApplicationModule } from './modules/application/application.module';
import { IdentityThrottlerGuard } from './modules/auth/identity-throttler.guard';
import { AuthModule } from './modules/auth/auth.module';
import { RequestContextMiddleware } from './modules/auth/request-context';
import { BackupDestinationModule } from './modules/backup-destination/backup-destination.module';
import { DatabaseBackupModule } from './modules/database-backup/database-backup.module';
import { ComposeModule } from './modules/compose/compose.module';
import { ComposeMountModule } from './modules/compose-mount/compose-mount.module';
import { InstanceBackupModule } from './modules/instance-backup/instance-backup.module';
import { InstanceEnvModule } from './modules/instance-env/instance-env.module';
import { InstanceUpdateModule } from './modules/instance-update/instance-update.module';
import { DnsProviderModule } from './modules/dns-provider/dns-provider.module';
import { InboxFeedModule } from './modules/inbox/inbox-feed.module';
import { ProxyDnsModule } from './modules/proxy-dns/proxy-dns.module';
import { ProxyReadTimeoutModule } from './modules/proxy-read-timeout/proxy-read-timeout.module';
import { OnboardingModule } from './modules/onboarding/onboarding.module';
import { InvitationModule } from './modules/invitation/invitation.module';
import { DatabaseMountModule } from './modules/database-mount/database-mount.module';
import { DatabaseModule } from './modules/database/database.module';
import { GitCredentialModule } from './modules/git-credential/git-credential.module';
import { SecretSourceModule } from './modules/secret-source/secret-source.module';
import { HttpMonitorModule } from './modules/http-monitor/http-monitor.module';
import { ResourceAlertModule } from './modules/resource-alert/resource-alert.module';
import { MonitoringModule } from './modules/monitoring/monitoring.module';
import { NotificationModule } from './modules/notification/notification.module';
import { JobModule } from './modules/job/job.module';
import { MaintenanceModule } from './modules/maintenance/maintenance.module';
import { DockerManagerModule } from './modules/docker-manager/docker-manager.module';
import { DatabaseCompanionModule } from './modules/database-companion/database-companion.module';
import { ManagedDatabaseModule } from './modules/managed-database/managed-database.module';
import { PanelDomainModule } from './modules/panel-domain/panel-domain.module';
import { ProjectModule } from './modules/project/project.module';
import { ProjectDeleteModule } from './modules/project-delete/project-delete.module';
import { ResourceStorageModule } from './modules/resource-storage/resource-storage.module';
import { ProjectTransferModule } from './modules/project-transfer/project-transfer.module';
import { VariableSetModule } from './modules/variable-set/variable-set.module';
import { ProxyModule } from './modules/proxy/proxy.module';
import { RegistryModule } from './modules/registry/registry.module';
import { ServerModule } from './modules/server/server.module';
import { SwarmModule } from './modules/swarm/swarm.module';
import { TemplateModule } from './modules/template/template.module';
import { TerminalModule } from './modules/terminal/terminal.module';
import { UserModule } from './modules/user/user.module';
import { VolumeBackupModule } from './modules/volume-backup/volume-backup.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Global baseline; auth endpoints tighten this with @Throttle().
    ThrottlerModule.forRoot({ throttlers: [{ ttl: 60_000, limit: 300 }] }),
    // The ONLY ScheduleModule.forRoot() (global). Nest keys dynamic modules by
    // reference, so one forRoot() per feature module created one ScheduleExplorer
    // each and every @Cron fired once per copy. See schedule-registration.spec.ts.
    ScheduleModule.forRoot(),
    DatabaseModule,
    UserModule,
    AuthModule,
    ApiTokenModule,
    AuditLogModule,
    ProjectModule,
    ProjectDeleteModule,
    ResourceStorageModule,
    VariableSetModule,
    ProjectTransferModule,
    TerminalModule,
    ServerModule,
    SwarmModule,
    NotificationModule,
    MonitoringModule,
    HttpMonitorModule,
    ResourceAlertModule,
    ComposeModule,
    TemplateModule,
    JobModule,
    VolumeBackupModule,
    MaintenanceModule,
    DockerManagerModule,
    DatabaseMountModule,
    ComposeMountModule,
    InvitationModule,
    InboxFeedModule,
    DnsProviderModule,
    ProxyDnsModule,
    ProxyReadTimeoutModule,
    OnboardingModule,
    InstanceBackupModule,
    InstanceUpdateModule,
    InstanceEnvModule,
    RegistryModule,
    ApplicationModule,
    ProxyModule,
    PanelDomainModule,
    GitCredentialModule,
    SecretSourceModule,
    ManagedDatabaseModule,
    DatabaseCompanionModule,
    BackupDestinationModule,
    DatabaseBackupModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    { provide: APP_GUARD, useClass: IdentityThrottlerGuard },
    { provide: APP_FILTER, useClass: DaemonUnreachableFilter },
  ],
})
export class AppModule implements NestModule {
  /** Every request runs inside an AsyncLocalStorage store (see request-context.ts). */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*path');
  }
}
