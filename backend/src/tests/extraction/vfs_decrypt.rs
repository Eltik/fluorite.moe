use crate::extraction::crypto_constants::*;
use crate::extraction::vfs_decrypt::{
    VfsStorageBlock, decrypt_block, is_valid_header, parse_block_info, process_vfs,
};

#[test]
fn is_valid_header_too_short() {
    assert!(!is_valid_header(&[0; 4]));
}

#[test]
fn is_valid_header_zeroes_invalid() {
    assert!(!is_valid_header(&[0; 8]));
}

#[test]
fn is_valid_header_correct_pair() {
    let a_raw: u32 = 0x12345678;
    let a = a_raw ^ HEADER_XOR_A;
    let xored = a_raw;
    let c1 = 4u32.wrapping_mul(xored) & 0xFFFF0000;
    let c2 = xored.rotate_right(14);
    let b = c1 ^ c2 ^ HEADER_XOR_B;

    let mut data = [0u8; 8];
    data[0..4].copy_from_slice(&(a ^ HEADER_XOR_A).to_be_bytes());
    // Wait - a IS a_raw ^ HEADER_XOR_A, so the 8 bytes store a and b in BE
    // is_valid_header reads a = BE(data[0..4]), b = BE(data[4..8])
    // xored = a ^ HEADER_XOR_A should give a_raw
    data[0..4].copy_from_slice(&a.to_be_bytes());
    data[4..8].copy_from_slice(&b.to_be_bytes());

    assert!(is_valid_header(&data));
}

#[test]
fn is_valid_header_corrupted_pair() {
    let a: u32 = 0x12345678;
    let mut data = [0u8; 8];
    data[0..4].copy_from_slice(&a.to_be_bytes());
    data[4..8].copy_from_slice(&0xDEADBEEFu32.to_be_bytes());
    assert!(!is_valid_header(&data));
}

#[test]
fn decrypt_block_small_buffer() {
    // <= 256 bytes: full AES decrypt
    let mut data = vec![0xAA; 128];
    let original = data.clone();
    decrypt_block(&mut data);
    assert_ne!(data, original);
}

#[test]
fn decrypt_block_large_buffer() {
    // > 256 bytes: scatter/gather AES
    let mut data = vec![0xBB; 1024];
    let original = data.clone();
    decrypt_block(&mut data);
    assert_ne!(data, original);
}

#[test]
fn decrypt_block_exactly_256_bytes() {
    let mut data = vec![0xCC; 256];
    let original = data.clone();
    decrypt_block(&mut data);
    assert_ne!(data, original);
}

#[test]
fn decrypt_block_257_bytes_uses_scatter_path() {
    let mut data = vec![0xDD; 257];
    let original = data.clone();
    decrypt_block(&mut data);
    assert_ne!(data, original);
}

#[test]
fn vfs_storage_block_compression() {
    let block = VfsStorageBlock {
        compressed_size: 100,
        uncompressed_size: 200,
        flags: 0x45, // compression bits = 0x05
    };
    assert_eq!(block.compression(), 5);
}

#[test]
fn vfs_storage_block_compression_zero() {
    let block = VfsStorageBlock {
        compressed_size: 100,
        uncompressed_size: 100,
        flags: 0x00,
    };
    assert_eq!(block.compression(), 0);
}

/// Header of a real container whose block info is stored uncompressed.
#[rustfmt::skip]
const HEADER: [u8; 48] = [
    0x21, 0x8e, 0x52, 0xae, 0xfd, 0x4e, 0x4a, 0x45, 0xdd, 0x0c, 0xbd, 0xbf, 0xab, 0xe2, 0xbd,
    0xbf, 0xab, 0xea, 0x84, 0x5d, 0x1e, 0x04, 0x1a, 0x4b, 0x3a, 0xb2, 0xee, 0xba, 0x40, 0xf1,
    0xe1, 0xa7, 0xdd, 0x0c, 0xe3, 0x48, 0xe5, 0x8a, 0xee, 0xba, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00,
];

/// Its block info: the block count, one block, the node count and one node.
#[rustfmt::skip]
const BLOCK_INFO: [u8; 75] = [
    0x4d, 0xf5, 0x3c, 0xb2, 0x01, 0x15, 0xc8, 0xd7, 0xdd, 0x0f, 0x76, 0x00, 0xdd, 0x0d, 0x9f,
    0xc2, 0x76, 0x5a, 0xd1, 0xe2, 0xff, 0x3f, 0x24, 0x88, 0xe5, 0x88, 0x84, 0x5d, 0x1e, 0x05,
    0xca, 0x08, 0xe5, 0x8b, 0xd4, 0xd7, 0xd7, 0xb9, 0xf1, 0xf7, 0xa2, 0xf3, 0xa6, 0xab, 0xfc,
    0xf9, 0xa2, 0xff, 0xa0, 0xaf, 0xe6, 0xe4, 0xbd, 0xbc, 0xb4, 0xe7, 0xe7, 0xe3, 0xb9, 0xbf,
    0xba, 0xbb, 0xb8, 0xeb, 0xe8, 0xec, 0x86, 0x83, 0xd4, 0x8c, 0x00, 0x84, 0x5d, 0x1e, 0x06,
];

/// A real locked block entry: 124 bytes that unpack to 216.
const LOCKED_BLOCK: [u8; 14] = [
    0xec, 0xf6, 0xee, 0x66, 0xdd, 0x0c, 0x78, 0x0c, 0xdd, 0x0c, 0xb0, 0xc9, 0xdd, 0x0b,
];

/// `BLOCK_INFO` with its block replaced by the locked one.
fn locked_block_info() -> Vec<u8> {
    [&BLOCK_INFO[..4], &LOCKED_BLOCK, &BLOCK_INFO[14..]].concat()
}

#[test]
fn parse_block_info_reads_blocks_and_nodes() {
    let (blocks, nodes) = parse_block_info(&BLOCK_INFO).unwrap();
    assert_eq!(blocks.len(), 1);
    assert!(!blocks[0].is_locked());
    assert_eq!(nodes.len(), 1);
    assert!(nodes[0].name.starts_with("CAB-"));
}

#[test]
fn parse_block_info_reads_the_extra_field_of_locked_blocks() {
    let (blocks, nodes) = parse_block_info(&locked_block_info()).unwrap();
    assert_eq!(blocks.len(), 1);
    assert!(blocks[0].is_locked());
    assert_eq!(blocks[0].compressed_size, 124);
    assert_eq!(blocks[0].uncompressed_size, 216);
    assert_eq!(nodes.len(), 1);
    assert!(nodes[0].name.starts_with("CAB-"));
}

#[test]
fn parse_block_info_rejects_bad_counts() {
    // Garbage counts are billions of entries: an error, not an allocation of that size.
    for count_at in [0, 14] {
        let mut info = BLOCK_INFO;
        info[count_at..count_at + 4].fill(0);
        assert!(parse_block_info(&info).is_err());
    }
}

#[test]
fn parse_block_info_rejects_truncated_data() {
    for info in [BLOCK_INFO.to_vec(), locked_block_info()] {
        for len in 0..info.len() {
            assert!(parse_block_info(&info[..len]).is_err(), "{len} bytes");
        }
    }
}

#[test]
fn process_vfs_zero_fills_locked_blocks() {
    let info = locked_block_info();
    // Scramble the new block info size into the header (the inverse of `read_header`).
    let scrambled = (info.len() as u32 ^ CBI_UBI_FINAL_XOR).rotate_left(18);
    let low = scrambled as u16;
    let high = (scrambled >> 16) as u16 ^ low ^ MERGE_XOR_16;
    let mut data = HEADER.to_vec();
    data[8..10].copy_from_slice(&low.to_be_bytes());
    data[38..40].copy_from_slice(&high.to_be_bytes());
    data.extend(info);
    data.resize(data.len().next_multiple_of(16), 0);
    data.extend([0xaa; 124]);

    let (vfs, output) = process_vfs(&data).unwrap();
    assert!(vfs.blocks[0].is_locked());
    assert_eq!(output, [0; 216]);
}
