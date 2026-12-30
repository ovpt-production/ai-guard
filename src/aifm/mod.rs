//! Mode 2 AIFM-023 control plane: live policy attestation, CAS activations,
//! mission dispatch, Kubernetes Job/Pod reconciliation, and C12 admission views.
//!
//! Strictly opt-in (`--aifm-config`): Mode 1 Standalone leaves this module
//! inactive (`GatewayState.aifm == None`) and Store15/16 untouched.
pub mod auth;
pub mod model;
pub mod persistent_workspaces;
pub mod service;
pub mod store;
pub mod warm_pool;
pub mod warm_pool_controller;

pub use auth::{
    AifmAuthError, AifmAuthenticator, AifmMachineCredentialConfig, AifmMachineIdentity,
    AifmMachineRole,
};
pub use model::{
    AIFM_ERROR_V1, AifmErrorCodeV1, AifmErrorEnvelopeV1, DATA_WORKSPACE_KILL_SWITCH_V1,
    DataWorkspaceKillSwitchRequestV1, DataWorkspaceKillSwitchResponseV1, DataWorkspaceQuotaV1,
    EPHEMERAL_SANDBOX_LIST_V1, EphemeralSandboxIsolationV1, EphemeralSandboxListResponseV1,
    EphemeralSandboxViewV1, KillEphemeralSandboxRequestV1, MISSION_ADMISSION_V1,
    MISSION_CANCEL_REQUEST_V1, MISSION_OBSERVATION_V1, MISSION_OPERATION_REQUEST_V1,
    MISSION_REMOVE_REQUEST_V1, MISSION_RESUME_REQUEST_V1, MISSION_SUSPEND_FOR_APPROVAL_REQUEST_V1,
    MissionAdmissionViewV1, MissionApprovalCheckpointV1, MissionAssignmentV1,
    MissionMutationRequestV1, MissionObservationV1, MissionOperationRequestV1,
    MissionOperationStateV1, MissionResumeRequestV1, MissionSuspendForApprovalRequestV1,
    POLICY_ACTIVATION_OBSERVATION_V1, POLICY_ACTIVATION_REQUEST_V1, POLICY_OBSERVATION_V1,
    POLICY_REVISION_OBSERVATION_V1, POLICY_REVISION_REQUEST_V1, PolicyActivationObservationV1,
    PolicyActivationRequestV1, PolicyObservationV1, PolicyRevisionObservationV1,
    PutPolicyRevisionRequestV1, WorkloadIdentityV1, normalize_data_workspace_slug,
    valid_data_workspace_slug, validate_optional_data_workspace,
};
pub use persistent_workspaces::{
    AIGUARD_PROXY_AUTH_VERSION_V3, CreatePersistentWorkspaceRequestV1, DEFAULT_AIFM_SKILLS_URL,
    DEFAULT_MODELS_CATALOG_URL, DEFAULT_SKILLS_DIR, DEFAULT_WORKSPACE_DIR,
    DEFAULT_WORKSPACE_STORAGE_MIB, DockerPersistentWorkspaceBackend, EMPTY_BODY_SHA256_HEX,
    HEADER_AIGUARD_AUTH_VERSION, HEADER_AIGUARD_BODY_SHA256, HEADER_AIGUARD_NONCE,
    IssueUiTicketRequestV1, K8sOrphanResourcesReport, KillPersistentWorkspaceRequestV1,
    KubernetesPersistentWorkspaceBackend, MAX_WORKSPACE_STORAGE_MIB, MIN_WORKSPACE_STORAGE_MIB,
    PERSISTENT_WORKSPACE_SCHEMA_V1, PROXY_REQUEST_HMAC_DOMAIN_V3, PVC_ACCESS_MODE_RWO,
    PVC_ACCESS_MODE_RWOP, PersistentWorkspaceActionRequestV1, PersistentWorkspaceBackend,
    PersistentWorkspaceBackendError, PersistentWorkspaceC14RelayConfigV1,
    PersistentWorkspaceCheckpointResponseV1, PersistentWorkspaceDeleteResponseV1,
    PersistentWorkspaceListResponseV1, PersistentWorkspaceReadinessV1, PersistentWorkspaceRecordV1,
    PersistentWorkspaceResourcesV1, PersistentWorkspaceRuntimeKindV1,
    PersistentWorkspaceSkillsSyncResponseV1, PersistentWorkspaceStateV1, UI_PROXY_COOKIE_NAME,
    UI_PROXY_PATH_PREFIX, UiProxyAccessError, UiTicketResponseV1, VerifiedUiProxySessionV1,
    WORKSPACE_GUARD_TOKEN_PREFIX, build_docker_run_args,
    build_docker_run_args_with_workspace_creds, build_kubernetes_workspace_network_policy,
    build_kubernetes_workspace_network_policy_for_peers, build_kubernetes_workspace_pod,
    build_kubernetes_workspace_pvc, build_kubernetes_workspace_pvc_with_access_mode,
    build_zero_secret_worker_env, derive_aifm_internal_urls, derive_workspace_guard_credentials,
    derive_workspace_guard_credentials_for_generation, generate_proxy_request_nonce,
    is_valid_workspace_pvc_access_mode, parse_workspace_guard_token, sha256_hex_lowercase,
    sign_proxy_identity_headers, sign_proxy_identity_headers_scoped, sign_proxy_request_headers_v3,
    sign_ui_ticket_binding, verify_proxy_identity_signature,
    verify_proxy_identity_signature_scoped, verify_proxy_request_signature_v3,
    verify_ui_ticket_binding, workspace_volume_name, workspace_workload_name,
};
pub use service::{
    AIFM_CONFIG_SCHEMA_V1, AifmAllowedImageV1, AifmClock, AifmConfigV1, AifmKubernetesConfigV1,
    AifmServerEgressPolicyV1, AifmService, AifmServiceError, AifmServiceRuntimeOptions,
    BrowserEgressEvaluateRequestV1, BrowserEgressPermitListResponseV1,
    BrowserEgressPermitRevokeResponseV1, C12EgressEvaluateRequestV1, DataWorkspacePolicyConfigV1,
    IssueBrowserEgressPermitRequestV1, KillSwitchMissionReport, MediatedConnectDecisionV1,
    MediatedConnectRequestV1, PersistentWorkspaceBackendConfigV1, SystemClock,
    WarmPoolTerminateRequestV1, WebEgressMediatorConfigV1, WorkspaceGuardAuthError,
    WorkspaceGuardIdentity, validate_ui_proxy_origin,
};
pub use store::{AifmStore, AifmStoreError, MissionCreatePhaseV1};
pub use warm_pool::{
    AttemptBindingV1, CloudMissionKindV1, IsolationProfileV1, KernelIsolationKindV1,
    PodClaimReceiptV1, PodResourceAllocationV1, PodUidV1, QualifiedRuntimeClassV1,
    TenantQuotaConfigV1, TenantQuotaUsageV1, TerminationReasonV1, VirginNetworkModeV1,
    VirginPodCandidateV1, VirginityViolationV1, WARM_POOL_CONFIG_SCHEMA_V1, WarmPodStateV1,
    WarmPoolAuditEventV1, WarmPoolAuditKindV1, WarmPoolConfigV1, WarmPoolError, WarmPoolManager,
    WarmPoolStatusSnapshotV1, verify_kernel_isolation_runtime_class,
    verify_runtime_class_for_profile, verify_runtime_class_observation, verify_virgin_pod,
};
