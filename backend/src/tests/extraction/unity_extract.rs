use crate::extraction::unity::SerializedFile;
use crate::extraction::unity_extract::parse_text_asset;

#[test]
fn parse_text_asset_valid() {
    // Build: u32 name_len + name + padding + u32 script_len + script
    let name = b"test.json";
    let script = b"{\"key\": \"value\"}";

    let name_len = name.len() as u32;
    let aligned = (4 + name.len() + 3) & !3; // align to 4
    let script_len = script.len() as u32;
    let total = aligned + 4 + script.len();

    let mut data = vec![0u8; total];
    data[0..4].copy_from_slice(&name_len.to_le_bytes());
    data[4..4 + name.len()].copy_from_slice(name);
    data[aligned..aligned + 4].copy_from_slice(&script_len.to_le_bytes());
    data[aligned + 4..aligned + 4 + script.len()].copy_from_slice(script);

    let (parsed_name, parsed_script) = parse_text_asset(&data).unwrap();
    assert_eq!(parsed_name, "test.json");
    assert_eq!(parsed_script, script);
}

#[test]
fn parse_text_asset_too_short() {
    assert!(parse_text_asset(&[0; 4]).is_none());
    assert!(parse_text_asset(&[]).is_none());
}

#[test]
fn parse_text_asset_name_too_long() {
    // name_len > 10_000 is rejected
    let mut data = vec![0u8; 20];
    data[0..4].copy_from_slice(&10_001u32.to_le_bytes());
    assert!(parse_text_asset(&data).is_none());
}

#[test]
fn parse_text_asset_name_extends_beyond_data() {
    let mut data = vec![0u8; 10];
    data[0..4].copy_from_slice(&100u32.to_le_bytes()); // name_len=100, data only 10 bytes
    assert!(parse_text_asset(&data).is_none());
}

#[test]
fn parse_text_asset_empty_name() {
    // name_len = 0, aligned = 4, then script
    let script = b"content";
    let script_len = script.len() as u32;
    let total = 4 + 4 + script.len();
    let mut data = vec![0u8; total];
    data[0..4].copy_from_slice(&0u32.to_le_bytes()); // name_len=0
    data[4..8].copy_from_slice(&script_len.to_le_bytes());
    data[8..8 + script.len()].copy_from_slice(script);

    let (name, content) = parse_text_asset(&data).unwrap();
    assert_eq!(name, "");
    assert_eq!(content, script);
}

#[test]
fn parse_text_asset_empty_script() {
    let name = b"file";
    let name_len = name.len() as u32;
    let aligned = (4 + name.len() + 3) & !3;
    let total = aligned + 4;
    let mut data = vec![0u8; total];
    data[0..4].copy_from_slice(&name_len.to_le_bytes());
    data[4..4 + name.len()].copy_from_slice(name);
    data[aligned..aligned + 4].copy_from_slice(&0u32.to_le_bytes()); // script_len=0

    let (parsed_name, script) = parse_text_asset(&data).unwrap();
    assert_eq!(parsed_name, "file");
    assert!(script.is_empty());
}

#[test]
fn parse_text_asset_script_too_large() {
    let name = b"x";
    let name_len = name.len() as u32;
    let aligned = (4 + name.len() + 3) & !3;
    let total = aligned + 4;
    let mut data = vec![0u8; total];
    data[0..4].copy_from_slice(&name_len.to_le_bytes());
    data[4..4 + name.len()].copy_from_slice(name);
    // script_len = 100_000_001 (exceeds 100M limit)
    data[aligned..aligned + 4].copy_from_slice(&100_000_001u32.to_le_bytes());
    assert!(parse_text_asset(&data).is_none());
}

/// A SerializedFile (version 22, no type trees) of Texture2D objects with these bytes.
fn serialized_file(objects: &[&[u8]]) -> Vec<u8> {
    const DATA_OFFSET: usize = 256;
    let size = DATA_OFFSET + objects.iter().map(|o| o.len()).sum::<usize>();
    let mut out = Vec::new();
    for field in [0u32, 0, 22, 0] {
        out.extend(field.to_be_bytes());
    }
    out.extend([0; 4]); // little endian from the metadata on
    out.extend(0u32.to_be_bytes());
    for field in [size as u64, DATA_OFFSET as u64, 0] {
        out.extend(field.to_be_bytes());
    }
    out.extend(b"2021.3.34f5\0");
    out.extend(19i32.to_le_bytes());
    out.push(0); // no type trees
    out.extend(1i32.to_le_bytes());
    out.extend(28i32.to_le_bytes());
    out.push(0);
    out.extend((-1i16).to_le_bytes());
    out.extend([0; 16]);
    out.extend((objects.len() as i32).to_le_bytes());
    let mut start = 0u64;
    for (id, object) in (1i64..).zip(objects) {
        out.resize(out.len().next_multiple_of(4), 0);
        out.extend(id.to_le_bytes());
        out.extend(start.to_le_bytes());
        out.extend((object.len() as u32).to_le_bytes());
        out.extend(0i32.to_le_bytes());
        start += object.len() as u64;
    }
    out.extend([0; 12]); // no script types, externals or ref types
    out.resize(DATA_OFFSET, 0);
    out.extend(objects.concat());
    out
}

#[test]
fn serialized_file_drops_zeroed_objects() {
    let data = serialized_file(&[&[1, 0, 0, 0], &[0; 8], &[], &[0, 0, 0, 2]]);
    let sf = SerializedFile::parse(data).unwrap();
    let ids: Vec<_> = sf.objects.iter().map(|o| o.path_id).collect();
    assert_eq!(ids, [1, 3, 4]);
}
