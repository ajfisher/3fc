# Organiser deletion of unused game profiles

An organiser can delete a profile created in a scheduled game after removing
that exact registration while the player is still unassigned. A preview names
the player and describes the permanent change. Removing the player from the
game and deleting the profile remain separate actions.

| Profile state | Decision |
| --- | --- |
| Newly created with **Create and add**, then removed while unassigned from the same scheduled game | Eligible once the original creation receipt and history checks pass |
| Still registered, assigned, used again, claimed, invited, combined, or carrying other league records or match history | Keep |
| Created in the league directory, created through player self-join, or missing the creation and removal evidence | Keep |
| History rebuild pending, older generation present, comparison reference present, or membership evidence incomplete | Keep and report the reason |

Quick-create records its original registration and replay key on the existing
identity. The scheduled-game removal carries that evidence forward only for the
original unassigned registration. The evidence is bound to the identity's
write revision, so even an older writer that preserves it invalidates it.
Directory deletion uses strongly consistent, bounded reads of the exact player
and history partitions plus known keys. It relies on verified reverse membership
coverage and never scans the app table. The preview writes no records.

Confirmation rechecks the organiser grant and the preview's row conditions in
one transaction. It removes the profile, directory entry, memberships and any
verified empty current history. It keeps the match and roster removal receipt,
rewrites the original creation receipt to return a generic `410 Gone`, and
keeps the minimal player deletion marker so retries cannot recreate the profile.
A newer registration, claim, history job or comparison makes confirmation
fail. An exact retry can recover a committed confirmation.

The existing history worker recognises the deletion marker for delayed job
deliveries. The scheduled cleanup worker uses the marker to settle an old
staging request by deleting the request alone. Grant that worker read and
condition-check access to the existing `PLAYER_IDENTITY_TOMBSTONE` partition
through the environment's Terraform before deploying the new cleanup worker.
Its write permissions stay scoped to history partitions.

To disable new deletions, roll the site and API back together. Keep the
tombstone-aware history workers until outstanding staging requests settle.
Rolling back leaves successfully deleted profiles deleted and their creation
receipt terminal. Restoration would be a separate, reviewed operation.
