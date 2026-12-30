# Where Dev Boxes may work

[`repositories.json`](repositories.json) lists the repositories, all in ourostack, whose issues and pull requests a Dev Box may pick up when they have the `dev-box` label. A Dev Box is a Windows machine in the cloud that agents work on.

Both sides read this one file, so adding a repository takes one change:

- whatever puts the `dev-box` label on, so nothing is offered that no box will take
- the pickup that starts a worker on a box, so a stray label anywhere else does nothing

**Add a repository once a worker on a box can get through its checks:** run them there, or push and read them on GitHub. Say in the pull request what you saw. To stop boxes working in a repository, take its name out; workers already running finish.

The list holds names only, in small letters, each once, 50 at most. If it can't be read, the pickup keeps using the last good copy.
