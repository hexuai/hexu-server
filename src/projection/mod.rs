//! Read model for observations from an authorized session event source.

use std::{collections::BTreeMap, io, num::NonZeroUsize, sync::Arc};
use tokio::sync::{Mutex, broadcast};

#[derive(Debug, PartialEq, Eq)]
pub struct Snapshot<T> {
    pub revision: u64,
    pub sessions: BTreeMap<String, Arc<T>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Change<T> {
    Upsert { id: String, session: Arc<T> },
    Remove { id: String },
}

#[derive(Debug, PartialEq, Eq)]
pub struct Event<T> {
    pub revision: u64,
    pub change: Change<T>,
}

/// A gap, duplicate, or out-of-order event requires a fresh snapshot.
#[derive(Debug, PartialEq, Eq)]
pub struct RevisionMismatch;

impl<T> Snapshot<T> {
    pub fn apply(&mut self, event: &Event<T>) -> Result<(), RevisionMismatch> {
        if self.revision.checked_add(1) != Some(event.revision) {
            return Err(RevisionMismatch);
        }
        self.apply_change(event.revision, &event.change);
        Ok(())
    }

    fn apply_change(&mut self, revision: u64, change: &Change<T>) {
        match change {
            Change::Upsert { id, session } => {
                self.sessions.insert(id.clone(), session.clone());
            }
            Change::Remove { id } => {
                self.sessions.remove(id);
            }
        }
        self.revision = revision;
    }
}

/// Revisions are local to one instance. Start a new snapshot after reconnecting
/// or after the receiver reports lag. Scope each instance before publishing.
pub struct Projection<T> {
    snapshot: Mutex<Snapshot<T>>,
    events: broadcast::Sender<Arc<Event<T>>>,
}

impl<T> Projection<T> {
    pub fn new(initial: BTreeMap<String, Arc<T>>, live_capacity: NonZeroUsize) -> Self {
        Self {
            snapshot: Mutex::new(Snapshot {
                revision: 0,
                sessions: initial,
            }),
            events: broadcast::channel(live_capacity.get()).0,
        }
    }

    /// Capture state and register for subsequent changes in one critical section.
    pub async fn subscribe(&self) -> (Snapshot<T>, broadcast::Receiver<Arc<Event<T>>>) {
        let snapshot = self.snapshot.lock().await;
        let events = self.events.subscribe();
        (
            Snapshot {
                revision: snapshot.revision,
                sessions: snapshot.sessions.clone(),
            },
            events,
        )
    }

    pub async fn publish(&self, change: Change<T>) -> io::Result<()> {
        let mut snapshot = self.snapshot.lock().await;
        let revision = snapshot
            .revision
            .checked_add(1)
            .ok_or_else(|| io::Error::other("projection revisions exhausted"))?;
        snapshot.apply_change(revision, &change);
        let _ = self.events.send(Arc::new(Event { revision, change }));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upsert(id: &str, value: u32) -> Change<u32> {
        Change::Upsert {
            id: id.into(),
            session: Arc::new(value),
        }
    }

    #[tokio::test]
    async fn snapshot_plus_replay_matches_fresh_snapshot() {
        let projection = Projection::new(
            BTreeMap::from([("a".into(), Arc::new(1))]),
            NonZeroUsize::new(4).unwrap(),
        );
        let (mut snapshot, mut events) = projection.subscribe().await;
        projection.publish(upsert("a", 2)).await.unwrap();
        projection.publish(upsert("b", 3)).await.unwrap();
        projection
            .publish(Change::Remove { id: "a".into() })
            .await
            .unwrap();

        for _ in 0..3 {
            snapshot.apply(&events.try_recv().unwrap()).unwrap();
        }
        assert_eq!(snapshot, projection.subscribe().await.0);
        assert_eq!(
            snapshot.sessions,
            BTreeMap::from([("b".into(), Arc::new(3))])
        );
        assert_eq!(
            snapshot.apply(&Event {
                revision: 3,
                change: upsert("a", 4)
            }),
            Err(RevisionMismatch)
        );
        assert_eq!(
            snapshot.apply(&Event {
                revision: 5,
                change: upsert("a", 4)
            }),
            Err(RevisionMismatch)
        );
        assert_eq!(snapshot, projection.subscribe().await.0);
    }

    #[tokio::test]
    async fn lag_requires_a_new_snapshot() {
        let projection = Projection::new(BTreeMap::new(), NonZeroUsize::new(1).unwrap());
        let (_, mut old) = projection.subscribe().await;
        projection.publish(upsert("a", 1)).await.unwrap();
        projection.publish(upsert("a", 2)).await.unwrap();
        assert!(matches!(
            old.try_recv(),
            Err(broadcast::error::TryRecvError::Lagged(1))
        ));
        let (mut snapshot, mut events) = projection.subscribe().await;
        assert_eq!(snapshot.revision, 2);
        projection.publish(upsert("b", 3)).await.unwrap();
        snapshot.apply(&events.try_recv().unwrap()).unwrap();
        assert_eq!(snapshot, projection.subscribe().await.0);
    }
}
