export type MasterPhase = "disconnected" | "adapter_open" | "bus_scanned" | "pdo_configured" | "cyclic" | "faulted";

export interface AdapterInfo {
  name: string;
  description: string;
  physical_ethernet: boolean;
  volatile?: boolean;
}

/** "Intel(R) Ethernet Connection I219-LM" fits the sidebar as "Intel Ethernet I219-LM"; the tooltip has the full name. */
export const shortAdapterName = (name: string) => name.replace(/\((R|TM)\)| Connection| Family| Controller/g, "");

export interface SlaveIdentity {
  vendor_id: number;
  product_code: number;
  revision: number;
  serial_number: number;
}

export interface SlaveInfo {
  position: number;
  name: string;
  identity: SlaveIdentity;
  state: number;
  al_status: number;
  input_size: number | null;
  output_size: number | null;
  configured_address?: number;
  chip_model: string;
  register_family: string;
  raw_state?: number | null;
  pdi_type?: number | null;
  pdi_config?: number | null;
  dl_status?: number | null;
  esc_config?: number | null;
  sync_latch_config?: number | null;
  eeprom_written?: boolean;
  eeprom_readback_mismatch?: boolean;
  diagnostic_profile?: string;
  pdo_size_source?: "mapped" | "cache" | "sii" | "sm" | "unknown";
  esc_info?: string | null;
  esc_hardware?: string | null;
  esc_hardware_error?: string | null;
  eeprom_status?: number | null;
  eeprom_status_error?: string | null;
  eeprom_prefix?: string | null;
  eeprom_prefix_error?: string | null;
  product_type?: string | null;
  product_model?: string | null;
  sii_status?: "unknown" | "unreadable" | "blank" | "invalid" | "header_valid";
  sii_error?: string | null;
  eeprom_capacity?: number | null;
  identity_valid?: boolean | null;
  scan_errors?: string[];
  state_error?: string | null;
  state_error_kind?: "invalid_state" | "read_failed" | "no_response" | "link_disconnected" | null;
  observed_al_status?: number | null;
  last_confirmed_state?: number | null;
  last_confirmed_raw_state?: number | null;
  last_confirmed_al_status?: number | null;
}

export interface WorkbenchStatus {
  host_generation: number;
  phase: MasterPhase;
  adapter?: string | null;
  connected: boolean;
  isolated?: boolean;
  cycle_running: boolean;
  cycle_run_id?: number | null;
  /** Cycle members of the active cycle. */
  cycle_positions?: number[] | null;
  slaves: SlaveInfo[];
  worker_healthy?: boolean;
  worker_state?: string;
  queue_depth?: number;
  session_id: number;
  revision: number;
  last_error?: string | null;
  last_scan?: { link_up: boolean | null } | null;
}

export interface AutoScanAttempt {
  adapter: string;
  probe_only: boolean;
  link_up?: boolean | null;
  slave_count: number;
  elapsed_ms: number;
  timed_out?: boolean;
  error?: string;
  disconnect_error?: string;
}

export interface AutoScanResult {
  adapters: AdapterInfo[];
  selected_adapter: string;
  connected: boolean;
  isolated?: boolean;
  slaves: SlaveInfo[];
  attempts: AutoScanAttempt[];
}

export interface BridgeEvent<T = unknown> {
  kind: string;
  data: T;
  host_generation?: number;
  session_id?: number;
}

export interface BridgeExitInfo {
  message: string;
  reason: string;
  exit_code?: number;
  stderr_tail?: string;
  log_path?: string;
  last_request_id?: number;
  last_method?: string;
  host_generation?: number;
}

export interface BusPort {
  type: "none" | "unconfigured" | "ebus" | "mii" | "reserved";
  link: boolean;
  loop_closed: boolean;
  communication: boolean;
}

export interface BusTopologySlave {
  position: number;
  parent: number | null;
  parent_port: number | null;
  entry_port: number | null;
  ports: BusPort[];
}

export interface BusTopology {
  slaves: BusTopologySlave[];
  warning?: string;
}

export interface BusPortCounters {
  invalid_frame: number;
  rx_error: number;
  forwarded: number;
  lost_link: number;
}

export type BusCounterSlave = {
  position: number;
  dl_status: number;
  ports: BusPortCounters[];
  processing_unit: number;
  pdi: number;
  pdi_error_code: number;
} | { position: number; error: string };

export interface FrameStats {
  cyclic_sent: number;
  acyclic_sent: number;
  cyclic_lost: number;
  acyclic_lost: number;
  acyclic_wkc_errors: number;
  tx_errors: number;
  rx_errors: number;
  timestamp_ms: number;
}

/** Per-slave images and WKC are indexed by position - 1. */
export interface CycleSnapshot { cycle_run_id: number; inputs: string[]; outputs: string[]; input_valid?: boolean[]; actual_wkc: number; expected_wkc: number; cycle_count: number; timeout_count: number; lost_frames: number; wkc_error_count: number; consecutive_errors: number; period_us?: number; late_count?: number; max_interval_us?: number; max_jitter_us?: number | null; missed_ticks?: number; slave_wkc: ({ actual: number; expected: number; errors: number } | null)[] }

export interface CoeEntry {
  subindex: number;
  name: string;
  data_type: number;
  bit_length: number;
  access: number;
  type_name?: string;
}

export interface CoeObject {
  index: number;
  name: string;
  object_code: number;
  max_subindex: number;
  entries: CoeEntry[];
}

export interface CoeDictionary {
  source: "sdo_info" | "esi";
  objects: CoeObject[];
}

export interface PdoEntry {
  direction: "rx" | "tx";
  pdo_index: number;
  index: number;
  subindex: number;
  bit_length: number;
  bit_offset: number;
  name?: string;
  data_type?: string;
  pdo_name?: string;
  sm?: number | null;
}

export interface PdoMapping {
  rx: PdoEntry[];
  tx: PdoEntry[];
  device_type?: number | null;
}

export interface RegisterManualReference {
  filename: string;
  title: string;
  section?: string | null;
  pdf_page?: number | null;
  version?: string;
  sha256?: string;
  page_count?: number;
}

export interface RegisterDefinition {
  definition_id?: string;
  profile?: string;
  source_chip?: string;
  address: number;
  address_text?: string;
  address_space?: string;
  address_space_label?: string;
  size?: number;
  width?: number;
  width_bits?: number;
  name: string;
  group: string;
  access: string;
  master_access?: string;
  pdi_access?: string;
  master_access_allowed?: boolean;
  direct_read_allowed?: boolean;
  direct_write_allowed?: boolean;
  automatic_read_allowed?: boolean;
  requires_manual_read?: boolean;
  is_reserved?: boolean;
  aliases?: string[];
  official_name?: string;
  channel_kind?: string;
  channel_index?: number;
  dangerous?: boolean;
  description: string;
  documentation_notes?: string[];
  reset_value?: string;
  power_on_default?: string;
  state_restriction?: string;
  hardware_condition?: string;
  reserved_bits_rule?: string;
  byte_order?: string;
  read_side_effects?: string[];
  write_side_effects?: string[];
  write_sequence?: string;
  confidence?: string;
  fields?: { bits: string; name: string; ecat_access?: string; pdi_access?: string; access?: string; reserved?: boolean; description?: string; reset_value?: string; enum_values?: { value: string; meaning: string }[]; read_semantics?: string }[];
  field_variants?: { name: string; fields: NonNullable<RegisterDefinition["fields"]> }[];
  bit_fields?: { name: string; shift: number; bits: number; access?: string; reserved?: boolean; description?: string }[];
  source?: { source_id: string; section?: string; page?: number | string; pdf_page?: number }[];
  manuals?: RegisterManualReference[];
}

export interface OperationProgress {
  operation: string;
  stage: string;
  completed: number;
  total: number;
  detail: string;
  cancellable?: boolean;
}

export interface EsiDevice {
  ordinal?: number;
  name: string;
  type_name: string;
  product_code: number;
  revision?: number;
  revision_number?: number;
  serial_number: number;
  group_type?: string;
  eeprom_byte_size?: number;
  byte_size?: number;
  config_data?: string;
  /** ESI ImageData16x14 as base64 BMP: the Device image, else its Group image; empty when absent. */
  icon?: string;
  [key: string]: unknown;
}

export const stateLabel = (state: number) =>
  ({ 0: "未知", 1: "INIT", 2: "PREOP", 3: "BOOT", 4: "SAFEOP", 8: "OP" })[state] ??
  `0x${state.toString(16).toUpperCase()}`;

export const hex = (value: number, width = 4) =>
  `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;

// Rust sessions gate operations per slave; the original engine gates on the whole bus.
export const slaveInCycle = (status: WorkbenchStatus, position?: number) =>
  status.cycle_positions ? position !== undefined && status.cycle_positions.includes(position) : status.cycle_running;

export const eepromBlockedByOp = (status: WorkbenchStatus, slave?: SlaveInfo) =>
  slave?.state === 8 || slaveInCycle(status, slave?.position);
