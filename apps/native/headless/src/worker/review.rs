//! Each desktop review process owns one private recording.
use super::{Value, mpsc, send};
use oip_world::review::Review;

pub(super) fn serve(msg: Value, rx: mpsc::Receiver<Value>) -> Result<(), String> {
    let mut review = Review::default();
    for request in std::iter::once(msg).chain(rx) {
        let (header, poses) = review.command(request, crate::CATALOG);
        send(&header, &poses)?;
    }
    Ok(())
}
