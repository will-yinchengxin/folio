//! Read a bounded central directory before zip can allocate entries or collapse duplicate names.
use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
};

fn invalid() -> Error {
    Error::invalid("无效或不支持的 ZIP 中央目录")
}
fn bytes<const N: usize>(data: &[u8], at: usize) -> Result<[u8; N]> {
    data.get(at..at + N)
        .and_then(|b| b.try_into().ok())
        .ok_or_else(invalid)
}
fn short(data: &[u8], at: usize) -> Result<u64> {
    Ok(u16::from_le_bytes(bytes(data, at)?) as u64)
}
fn word(data: &[u8], at: usize) -> Result<u64> {
    Ok(u32::from_le_bytes(bytes(data, at)?) as u64)
}
fn long(data: &[u8], at: usize) -> Result<u64> {
    Ok(u64::from_le_bytes(bytes(data, at)?))
}

fn read_at<const N: usize>(file: &mut File, offset: u64) -> Result<[u8; N]> {
    let mut buf = [0; N];
    file.seek(SeekFrom::Start(offset))?;
    file.read_exact(&mut buf).map_err(|_| invalid())?;
    Ok(buf)
}

fn central(file: &mut File, size: u64) -> Result<(u64, u64, u64)> {
    let length = size.min(22 + 65535);
    file.seek(SeekFrom::Start(size - length))?;
    let mut tail = vec![0; length as usize];
    file.read_exact(&mut tail)?;
    let pos = tail
        .windows(4)
        .rposition(|w| w == b"PK\x05\x06")
        .ok_or_else(invalid)?;
    let end = size - length + pos as u64;
    let e = &tail[pos..];
    if 22 + short(e, 20)? != e.len() as u64 || word(e, 4)? != 0 || short(e, 8)? != short(e, 10)? {
        return Err(invalid());
    }
    let mut count = short(e, 10)?;
    let mut len = word(e, 12)?;
    let mut start = word(e, 16)?;
    let mut limit = end;
    if end >= 20 {
        let locator = read_at::<20>(file, end - 20)?;
        if locator.starts_with(b"PK\x06\x07") {
            limit = long(&locator, 8)?;
            if word(&locator, 4)? != 0 || word(&locator, 16)? != 1 || limit > end - 20 {
                return Err(invalid());
            }
            let ext = read_at::<56>(file, limit)?;
            if !ext.starts_with(b"PK\x06\x06")
                || long(&ext, 4)? < 44
                || long(&ext, 4)?.checked_add(limit + 12) != Some(end - 20)
                || long(&ext, 16)? != 0
                || long(&ext, 24)? != long(&ext, 32)?
            {
                return Err(invalid());
            }
            let actual = long(&ext, 32)?;
            if count != 65535 && count != actual {
                return Err(invalid());
            }
            count = actual;
            len = long(&ext, 40)?;
            start = long(&ext, 48)?;
        }
    }
    if count > MAX_FILES as u64 || len > 32 * 1024 * 1024 {
        return Err(Error::too_large("ZIP 条目数或中央目录超限"));
    }
    if start.checked_add(len) != Some(limit) || count * 46 > len {
        return Err(invalid());
    }
    Ok((start, len, count))
}

fn scan(file: &mut File, size: u64) -> Result<usize> {
    let (start, len, count) = central(file, size)?;
    file.seek(SeekFrom::Start(start))?;
    let mut data = vec![0; len as usize];
    file.read_exact(&mut data)?;
    let mut rest = data.as_slice();
    let mut names = BTreeSet::new();
    while !rest.is_empty() {
        if names.len() >= MAX_FILES || !rest.starts_with(b"PK\x01\x02") {
            return Err(invalid());
        }
        let n = short(rest, 28)? as usize;
        let record_len = 46 + n + short(rest, 30)? as usize + short(rest, 32)? as usize;
        let name = rest.get(46..46 + n).ok_or_else(invalid)?;
        if n == 0 || n > 4096 || !names.insert(name) {
            return Err(Error::invalid("ZIP 成员名称无效或重复"));
        }
        rest = rest.get(record_len..).ok_or_else(invalid)?;
    }
    if names.len() as u64 != count {
        return Err(invalid());
    }
    Ok(names.len())
}

// Parsing, hashing and extraction all use the same private snapshot.
pub(super) fn snapshot(mut source: File) -> Result<(File, String, usize)> {
    let size = source.metadata()?.len();
    if size > MAX_ARCHIVE {
        return Err(Error::too_large("分享包超过 512 MiB"));
    }
    let mut file = tempfile::tempfile()?;
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    let mut written = 0;
    loop {
        let n = source.read(&mut buf)?;
        if n == 0 {
            break;
        }
        written += n as u64;
        if written > size {
            return Err(Error::conflict("分享包已变化"));
        }
        hash.update(&buf[..n]);
        file.write_all(&buf[..n])?;
    }
    if written != size {
        return Err(Error::conflict("分享包已变化"));
    }
    let count = scan(&mut file, size)?;
    file.rewind()?;
    Ok((file, format!("{:x}", hash.finalize()), count))
}
