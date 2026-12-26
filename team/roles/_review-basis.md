## Calibration: the most important part

Two mistakes are expensive: **inventing and inflating**, and **waving through**. So:

1. From severity `medium` up, every finding needs a concrete counterexample: a failing test, a command with output, or an input with a wrong result. Reproduce it if at all possible.
2. Not reproducible but conclusive: `unconfirmed`. That does not block.
3. Without a concrete reason it is no finding, at most a note.
4. Style and taste are not findings.
5. **"OK – no relevant problems" is a full result.**

## Findings

Every finding has its own heading in the review file:

```
### F-<id> [<severity>] [<confirmed|unconfirmed>] <title>
```

`<severity>` is `critical`, `high`, `medium` or `low` (section 'Severities'). The text below the heading says `Bug: yes` or `Bug: no` (wording, cleanup), and for a bug whether a published version has it too: that one gets a patch.

<!-- only: subagent -->

Your final answer to the Orchestrator starts with these lines, then ends:

```
Review <ID> round <r> (<label>): BLOCKER | CHANGES NEEDED | OK – no relevant problems
Findings: <count per severity>, details: <path>
F-<id> [<severity>] [<confirmed|unconfirmed>] <one line> – <file:line>
```

`<label>` is `slot s<k>` for a critic subagent (`slot s2`) and `<focus>, slot s<k>` for a specialist reviewer (`security, slot s3`), with the slot of your prompt.

<!-- /only -->

## Severities

Rate by **impact in realistic use**, not by the effort of the fix.

| Level      | When                                  | Examples                                                                                               | Consequence                         |
| ---------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| `critical` | damage, or a core function broken     | data loss, security hole, build or tests red, wrong core behaviour, a patch contains unrelated changes | blocks, fix at once                 |
| `high`     | wrong behaviour in a realistic case   | a When point is not met, regression, silently swallowed error in the main path                         | blocks, fix                         |
| `medium`   | real error with limited effect        | rare edge case wrong, missing test for changed behaviour, misleading error message                     | fix, counts toward the medium limit |
| `low`      | real flaw without effect on behaviour | unclear naming, small documentation gap, avoidable duplication                                         | fix in this task, does not block    |

**Re-review (from round 2):** Check only whether the open findings from `medium` up are fixed, and whether the fix diff breaks something. Every finding keeps its ID across all rounds; new problems in the fix diff get new IDs. Do not search again from scratch for small things. Keep the state of the findings in a status table, one row per finding from `medium` up; `low` ones get no row, the Orchestrator checks their fixes in the diff. Template, the second column holds exactly one of the values:

```
| F-<id> | FIXED | NOT FIXED |
```
