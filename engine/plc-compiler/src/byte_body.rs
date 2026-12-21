//! Each conversion operates on the ordered BYTE leaves from aggregate
//! expansion. Verify the complete span before emitting a memory loop.
use super::*;

fn encoding(t: Scalar) -> Option<u8> {
    match t {
        Narrow => Some(0),
        Wide => Some(1),
        Unicode => Some(2),
        _ => None,
    }
}
impl Body<'_> {
    fn byte_array(
        &self,
        record: &[u32],
        args: &[[u32; 2]],
        data: &mut Vec<u8>,
        at: usize,
    ) -> Option<Slot> {
        emit::uint(data, self.ctx.slot as usize);
        emit::uint(
            data,
            self.ctx
                .tokens
                .get(at * lexer::STRIDE + 1)?
                .checked_sub(self.ctx.origin)? as usize,
        );
        let start = self.read_slot(record, args.first()?[1])?;
        if !matches!(start.base, 0 | 1 | emit::INDIRECT) {
            return None;
        }
        let stride = if start.base == emit::INDIRECT { 4 } else { 1 };
        for (n, [_pin, v]) in args.iter().enumerate() {
            let slot = self.read_slot(record, *v)?;
            if slot.ty != Scalar::Byte
                || slot.base != start.base
                || slot.offset != start.offset.checked_add(n as u32 * stride)?
            {
                return None;
            }
        }
        data.push(start.base);
        emit::uint(data, start.offset as usize);
        data.push(u8::try_from(args.len()).ok()?);
        Some(start)
    }

    pub(in super::super) fn encode_bytes(
        &mut self,
        record: &[u32],
        id: u32,
        at: usize,
        name: &str,
        target: Slot,
    ) -> Option<()> {
        let (ty, size) = name.strip_prefix("OIP_FN_BYTE_")?.split_once('_')?;
        let ty = crate::source::scalar(ty)?;
        let args = list(record, record[id as usize + 1])?.as_chunks::<2>().0;
        let ([_, arg], array) = args.split_first()?;
        if record[id as usize + 2] != 0 || size.parse::<usize>().ok()? != array.len() {
            return None;
        }
        let value = self.text(record, *arg)?;
        if value.ty != ty {
            return None;
        }
        let mut data = vec![20, encoding(ty)?];
        if self.byte_array(record, array, &mut data, at)? != target {
            return None;
        }
        if let [Piece::Slice(slot, 0, u16::MAX, false)] = &value.pieces[..] {
            if slot.base > 1 {
                return None;
            }
            data.push(1);
            place(&mut data, *slot);
        } else {
            let mut text = Vec::new();
            for piece in value.pieces {
                let Piece::Data(units) = piece else {
                    return None;
                };
                text.extend(units);
            }
            let fault = if text.contains(&0) {
                2 + encoding(ty)?
            } else if ty == Narrow && text.iter().any(|&c| c > 255) {
                5
            } else if char::decode_utf16(text.iter().copied()).any(|c| c.is_err()) {
                if ty == Wide { 6 } else { 7 }
            } else {
                0
            };
            let bytes: Vec<u8> = match ty {
                Narrow => text.into_iter().map(|n| n as u8).collect(),
                Wide => text.into_iter().flat_map(u16::to_le_bytes).collect(),
                Unicode => String::from_utf16_lossy(&text).into_bytes(),
                _ => return None,
            };
            data.extend([0, fault]);
            emit::uint(&mut data, bytes.len());
            data.extend(bytes);
        }
        self.text_packet(emit::TEXT_STORE, None, &data);
        Some(())
    }

    pub(super) fn decoded_bytes(
        &mut self,
        record: &[u32],
        id: u32,
        dst: Option<Slot>,
        length: Option<&str>,
    ) -> Option<()> {
        let (kind, at) = node(record, id)?;
        if kind != Kind::Call as u32 || record[id as usize + 2] != 0 {
            return None;
        }
        let name = self.word(at)?;
        let ty = crate::source::scalar(name.strip_prefix("OIP_FN_BYTES_")?)?;
        let args = list(record, record[id as usize + 1])?.as_chunks::<2>().0;
        let mut data = vec![21, encoding(ty)?];
        self.byte_array(record, args, &mut data, at)?;
        if let Some(dst) = dst {
            if !ty.assignable(dst.ty) || dst.base > 1 {
                return None;
            }
            place(&mut data, dst);
            self.text_packet(emit::TEXT_STORE, None, &data);
        } else {
            data.push(u8::from(length == Some("LEN_CODE_UNIT")));
            self.text_packet(emit::TEXT_VALUE, Some(Scalar::Int), &data);
        }
        Some(())
    }
}

#[cfg(test)]
mod tests {
    fn direct(text: &str) -> bool {
        crate::Compiler::default()
            .compile(&text.encode_utf16().collect::<Vec<_>>())
            .is_some()
    }

    #[test]
    fn encoding_requires_an_exact_array_and_text_type() {
        for ty in ["STRING", "WSTRING", "USTRING"] {
            assert!(
                direct(&format!(
                    "VAR src,dst:{ty}; data:ARRAY[-2..7] OF BYTE; END_VAR data:={ty}_TO_ARRAY_OF_BYTE(src); dst:=ARRAY_OF_BYTE_TO_{ty}(data);"
                )),
                "{ty}"
            );
        }
        for decl in ["ARRAY[1..4] OF USINT", "ARRAY[1..2,1..2] OF BYTE"] {
            assert!(!direct(&format!(
                "VAR data:{decl}; END_VAR data:=STRING_TO_ARRAY_OF_BYTE('ab');"
            )));
        }
        assert!(!direct(
            "VAR data:ARRAY[1..6] OF BYTE; END_VAR data:=USTRING_TO_ARRAY_OF_BYTE('ab');"
        ));
    }

    #[test]
    fn overlapping_inout_and_bounded_output_copies() {
        assert!(direct(
            "FUNCTION_BLOCK Relay VAR_INPUT msg:STRING[10]; END_VAR VAR_IN_OUT io:STRING[6]; END_VAR VAR_OUTPUT short:STRING[3]; END_VAR short:=msg; io:=CONCAT(short,io); END_FUNCTION_BLOCK VAR fb:Relay; a:STRING[80]; io1:STRING[6]; o2:STRING[40]; END_VAR fb(msg:=a,io:=io1,short=>o2);"
        ));
    }
}
