defmodule ChatServiceWeb.ChatChannel do
  use Phoenix.Channel

  alias ChatServiceWeb.TokenExpiry

  alias ChatService.Messages.MessageService
  alias ChatService.Conversations.Participation
  alias ChatService.Reactions.ReactionService
  alias ChatService.Messages.Message

  require Logger

  @doc """
  Join a chat conversation channel.

  The topic format is "chat:<conversation_id>".
  Verifies that the connecting user is a participant in the conversation.
  """
  @impl true
  def join("chat:" <> conversation_id, _payload, socket) do
    if TokenExpiry.expired?(socket) do
      {:error, %{reason: "invalid_token"}}
    else
      join_conversation(conversation_id, socket)
    end
  end

  defp join_conversation(conversation_id, socket) do
    user_id = socket.assigns.user_id

    # The same check as every HTTP route with a :chat_id (RequireParticipant).
    case Participation.fetch(user_id, conversation_id) do
      {:ok, _conversation} ->
        socket = assign(socket, :conversation_id, conversation_id)
        send(self(), :after_join)
        {:ok, %{conversation_id: conversation_id}, TokenExpiry.arm(socket)}

      {:error, :not_found} ->
        {:error, %{reason: "not_a_participant"}}

      {:error, _reason} ->
        {:error, %{reason: "failed_to_verify_participation"}}
    end
  end

  @impl true
  def handle_info(:atto_token_expired, socket) do
    TokenExpiry.disconnect(socket)
    {:noreply, socket}
  end

  def handle_info(:after_join, socket) do
    # Optionally load recent messages on join
    conversation_id = socket.assigns.conversation_id

    case MessageService.get_messages(conversation_id, limit: 25) do
      {:ok, %{messages: messages}} ->
        push(socket, "message_history", %{
          messages: Enum.map(messages, &Message.to_map/1)
        })

      {:error, _reason} ->
        Logger.warning("Failed to load message history for #{conversation_id}")
    end

    {:noreply, socket}
  end

  @impl true
  def handle_info({:new_message, message}, socket) do
    push(socket, "new_message", message)
    {:noreply, socket}
  end

  def handle_info({:reaction_added, payload}, socket) do
    push(socket, "reaction_added", payload)
    {:noreply, socket}
  end

  def handle_info({:reaction_removed, payload}, socket) do
    push(socket, "reaction_removed", payload)
    {:noreply, socket}
  end

  def handle_info({:message_edited, payload}, socket) do
    push(socket, "message_edited", payload)
    {:noreply, socket}
  end

  def handle_info({:message_deleted, payload}, socket) do
    push(socket, "message_deleted", payload)
    {:noreply, socket}
  end

  def handle_info({:message_pinned, payload}, socket) do
    push(socket, "message_pinned", payload)
    {:noreply, socket}
  end

  def handle_info({:message_unpinned, payload}, socket) do
    push(socket, "message_unpinned", payload)
    {:noreply, socket}
  end

  def handle_info(_msg, socket), do: {:noreply, socket}

  @doc """
  Handle incoming "new_message" events from the client.

  Payload: %{"content" => string, "content_type" => string (optional)}

  The message is saved, broadcast to all channel subscribers, and published to Kafka.
  """
  @impl true
  def handle_in("new_message", %{"content" => content} = payload, socket) do
    user_id = socket.assigns.user_id
    conversation_id = socket.assigns.conversation_id
    content_type = Map.get(payload, "content_type", "text")

    reply_opts =
      if payload["reply_to_id"] do
        [
          reply_to_id: payload["reply_to_id"],
          reply_to_content: payload["reply_to_content"] || "",
          reply_to_sender: payload["reply_to_sender"] || ""
        ]
      else
        []
      end

    extra_opts =
      [
        metadata: payload["metadata"],
        thread_id: payload["thread_id"],
        # Optional: the same send twice is stored once (ClientKey).
        client_key: payload["client_key"] || payload["clientKey"]
      ]
      |> Enum.reject(fn {_k, v} -> is_nil(v) or v == "" end)

    with {:ok, conversation} <- Participation.fetch(user_id, conversation_id),
         # The other side is in its 30 day deletion grace: nobody writes to it.
         false <- ChatService.Accounts.Deactivated.deactivated?(conversation.participant_id),
         opts <- [recipient_id: conversation.participant_id] ++ reply_opts ++ extra_opts,
         {:ok, message} <-
           MessageService.send_message(user_id, conversation_id, content, content_type, opts) do
      message_map = Message.to_map(message)
      # No broadcast here: MessageService.send_message already publishes
      # {:new_message, _} on "chat:<id>" and handle_info pushes it to every
      # subscriber. Broadcasting here too delivered each message twice to
      # everyone with the chat open (client, Oct 3 2026: every
      # messages_received_realtime arrived twice, 8 ms apart).

      # The user channels are notified inside MessageService.send_message,
      # the same way for this path and for REST.
      {:reply, {:ok, message_map}, socket}
    else
      true ->
        {:reply, {:error, %{reason: "recipient_unavailable"}}, socket}

      {:error, reason} ->
        Logger.error("Failed to send message via channel: #{inspect(reason)}")
        {:reply, {:error, %{reason: "send_failed"}}, socket}
    end
  end

  # Handle "typing" indicator events.
  #
  # Broadcasts typing status to all other participants in the channel.
  def handle_in("typing", %{"is_typing" => is_typing} = payload, socket) do
    user_id = socket.assigns.user_id
    conversation_id = socket.assigns.conversation_id
    # Slack shows "typing" inside the thread, not in the channel, so the
    # indicator carries the thread it belongs to. Absent for the main chat,
    # which is what every older client sends.
    thread_id = payload["thread_id"]

    Logger.info(
      "[TYPING] user=#{user_id} conv=#{conversation_id} is_typing=#{is_typing} thread=#{thread_id || "-"}"
    )

    broadcast_from!(socket, "typing", %{
      user_id: user_id,
      is_typing: is_typing,
      thread_id: thread_id
    })

    {:noreply, socket}
  end

  # Handle "mark_read" events.
  #
  # Marks all messages in the conversation as read for the current user.
  def handle_in("mark_read", _payload, socket) do
    user_id = socket.assigns.user_id
    conversation_id = socket.assigns.conversation_id

    case MessageService.mark_as_read(conversation_id, user_id) do
      {:ok, :marked} ->
        broadcast_from!(socket, "messages_read", %{
          user_id: user_id,
          conversation_id: conversation_id
        })

        {:reply, {:ok, %{status: "marked"}}, socket}

      {:error, reason} ->
        Logger.error("Failed to mark as read: #{inspect(reason)}")
        {:reply, {:error, %{reason: "mark_read_failed"}}, socket}
    end
  end

  # Handle "add_reaction" events from the client.
  # Payload: %{"message_id" => string, "emoji" => string}
  def handle_in("add_reaction", %{"message_id" => message_id, "emoji" => emoji}, socket) do
    user_id = socket.assigns.user_id
    conversation_id = socket.assigns.conversation_id

    # The channel is this conversation, but the message id comes from the
    # client: it has to be a message of this conversation.
    with :ok <- Participation.message_in_conversation(conversation_id, message_id),
         {:ok, _reaction} <-
           ReactionService.add_reaction(message_id, conversation_id, user_id, emoji) do
      {:reply, {:ok, %{status: "added"}}, socket}
    else
      {:error, :not_found} ->
        {:reply, {:error, %{reason: "message_not_found"}}, socket}

      {:error, reason} ->
        Logger.error("Failed to add reaction: #{inspect(reason)}")
        {:reply, {:error, %{reason: "add_reaction_failed"}}, socket}
    end
  end

  # Handle "remove_reaction" events from the client.
  # Payload: %{"message_id" => string, "emoji" => string}
  def handle_in("remove_reaction", %{"message_id" => message_id, "emoji" => emoji}, socket) do
    user_id = socket.assigns.user_id
    conversation_id = socket.assigns.conversation_id

    case ReactionService.remove_reaction(message_id, conversation_id, user_id, emoji) do
      :ok ->
        {:reply, {:ok, %{status: "removed"}}, socket}

      {:error, reason} ->
        Logger.error("Failed to remove reaction: #{inspect(reason)}")
        {:reply, {:error, %{reason: "remove_reaction_failed"}}, socket}
    end
  end

  # Handle "edit_message" events from the client.
  # Payload: %{"message_id" => string, "content" => string}
  # Only the original sender can edit.
  def handle_in(
        "edit_message",
        %{"message_id" => message_id, "content" => content} = payload,
        socket
      ) do
    user_id = socket.assigns.user_id
    conversation_id = socket.assigns.conversation_id
    # Only clients that know the iMessage limits ask the server to enforce them.
    enforce = payload["enforce_rules"] == true

    case MessageService.edit_message(message_id, conversation_id, user_id, content,
           enforce: enforce
         ) do
      {:ok, _payload} ->
        {:reply, {:ok, %{status: "edited"}}, socket}

      {:error, :forbidden} ->
        {:reply, {:error, %{reason: "not_sender"}}, socket}

      {:error, :not_found} ->
        {:reply, {:error, %{reason: "message_not_found"}}, socket}

      {:error, reason} when reason in [:edit_window_closed, :edit_limit_reached, :not_editable] ->
        {:reply, {:error, %{reason: Atom.to_string(reason)}}, socket}

      {:error, reason} ->
        Logger.error("Failed to edit message: #{inspect(reason)}")
        {:reply, {:error, %{reason: "edit_failed"}}, socket}
    end
  end

  # Handle "delete_message" events from the client.
  # Payload: %{"message_id" => string}
  # Only the original sender can delete. Performs a soft delete.
  def handle_in("delete_message", %{"message_id" => message_id}, socket) do
    user_id = socket.assigns.user_id
    conversation_id = socket.assigns.conversation_id

    case MessageService.delete_message(message_id, conversation_id, user_id) do
      {:ok, _payload} ->
        {:reply, {:ok, %{status: "deleted"}}, socket}

      {:error, :forbidden} ->
        {:reply, {:error, %{reason: "not_sender"}}, socket}

      {:error, :not_found} ->
        {:reply, {:error, %{reason: "message_not_found"}}, socket}

      {:error, reason} ->
        Logger.error("Failed to delete message: #{inspect(reason)}")
        {:reply, {:error, %{reason: "delete_failed"}}, socket}
    end
  end

  def handle_in(_event, _payload, socket) do
    {:noreply, socket}
  end
end
