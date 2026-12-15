use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn cycle_stop_is_available_without_opening_an_adapter() {
    let mut bus = Command::new(env!("CARGO_BIN_EXE_benchcat-bus"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let request =
        serde_json::to_vec(&json!({"id": 1, "method": "cycle_stop", "params": {}})).unwrap();
    let mut input = bus.stdin.take().unwrap();
    input
        .write_all(&(request.len() as u32).to_le_bytes())
        .unwrap();
    input.write_all(&request).unwrap();
    drop(input);
    let output = bus.wait_with_output().unwrap();
    assert!(output.status.success());
    let mut data = output.stdout.as_slice();
    let mut messages = Vec::new();
    while !data.is_empty() {
        let len = u32::from_le_bytes(data[..4].try_into().unwrap()) as usize;
        messages.push(serde_json::from_slice::<Value>(&data[4..4 + len]).unwrap());
        data = &data[4 + len..];
    }
    assert!(messages.contains(&json!({"id": 1, "ok": true, "result": null})));
    assert!(
        messages.contains(&json!({"event": "cycle_members", "data": {
            "period_ms": null, "positions": []
        }}))
    );
}
