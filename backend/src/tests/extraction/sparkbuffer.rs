use crate::extraction::sparkbuffer::parse_sparkbuffer;

#[test]
fn parse_sparkbuffer_too_small() {
    let result = parse_sparkbuffer(&[0; 8]);
    assert!(result.is_err());
    let err = result.unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
}

#[test]
fn parse_sparkbuffer_exactly_12_bytes_invalid() {
    // 12 bytes is minimum size but the offsets will be garbage
    let result = parse_sparkbuffer(&[0; 12]);
    assert!(result.is_err());
}

#[test]
fn parse_sparkbuffer_empty() {
    let result = parse_sparkbuffer(&[]);
    assert!(result.is_err());
}

#[test]
fn parse_sparkbuffer_map_of_longs() {
    let mut data = Vec::new();
    for offset in [12i32, 16, 24] {
        data.extend(offset.to_le_bytes()); // type definitions, root definition, data
    }
    data.extend(0i32.to_le_bytes()); // no type definitions
    data.extend([10, b'T', 0, 3, 3, 0, 0, 0]); // map "T" of long to long, padded
    data.extend(2i32.to_le_bytes());
    data.extend([0; 16]); // index table
    data.extend([0; 4]); // longs are 8-byte aligned
    for value in [1i64, -2, i64::MAX, i64::MIN] {
        data.extend(value.to_le_bytes());
    }
    assert_eq!(
        parse_sparkbuffer(&data).unwrap(),
        serde_json::json!({ "1": -2, i64::MAX.to_string(): i64::MIN })
    );
}
